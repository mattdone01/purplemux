import { randomBytes } from 'crypto';
import os from 'os';
import path from 'path';

// A child that starts in a working folder (later_spawn_cwd_hung). A spawn with `cwd` makes the parent wait for the
// child's exec, and the child moves to the folder and looks up the program before that exec. On a mount that does not
// answer, the child waits in the kernel and so does the server's thread (measured: the thread never came back). So a
// request with a folder starts /bin/sh from `/`, which the parent sees exec at once; that sh moves to the folder, finds
// the program and execs it. The program keeps the pid, the process group, stdin, its exit and its signals.
//
// The caller sees what a direct spawn gives. When the folder or the program is not there, the sh tests the named path
// (`[ -e ]`, `[ -d ]`, `[ -x ]`, `[ -L ]`, the nearest folder above it that exists, a PATH search) and reports Node's
// spawn code: on fd 3, closed before the exec, for a spawn that can take a fourth pipe; or on stderr as one line with a
// per-call random tag, for execFile, which takes none. A program's own output can then never pass for that report.
// Node's PWD and OLDPWD state goes back before the exec, since sh sets both.

/** Where the sh reports a failure before the exec: fd 3, or one tagged stderr line. */
export type TFailureChannel = 'fd3' | 'stderr';

const SCRIPT = [
  '__pmux_ch=$1 __pmux_tag=$2 __pmux_hp=$3 __pmux_p=$4 __pmux_ho=$5 __pmux_o=$6',
  'shift 6',
  '__pmux_fail() {',
  '  if [ "$__pmux_ch" = fd3 ]; then printf %s "$1" >&3; else printf "%s%s\\n" "$__pmux_tag" "$1" >&2; fi',
  '  exit 127',
  '}',
  // Why a path that `[ -e ]` did not find is not there, in __pmux_why. A link that does not resolve is ELOOP (a loop is;
  // a dangling link is ENOENT to the kernel, and reads "could not run" here, the safe side). Else the nearest folder
  // above it that exists decides: not a folder ENOTDIR, not searchable EACCES, else ENOENT.
  '__pmux_whyof() {',
  '  __pmux_q=$1',
  '  while :; do',
  '    if [ -L "$__pmux_q" ]; then __pmux_why=ELOOP; return; fi',
  '    __pmux_up=.',
  '    case $__pmux_q in */*) __pmux_up=${__pmux_q%/*}; __pmux_up=${__pmux_up:-/} ;; esac',
  '    if [ "$__pmux_up" = "$__pmux_q" ]; then __pmux_why=ENOENT; return; fi',
  '    __pmux_q=$__pmux_up',
  '    if [ -e "$__pmux_q" ]; then',
  '      if [ ! -d "$__pmux_q" ]; then __pmux_why=ENOTDIR; elif [ ! -x "$__pmux_q" ]; then __pmux_why=EACCES; else __pmux_why=ENOENT; fi',
  '      return',
  '    fi',
  '  done',
  '}',
  'cd -P -- "$1" 2>/dev/null || {',
  '  if [ ! -e "$1" ]; then __pmux_whyof "$1"; __pmux_fail "$__pmux_why"; elif [ ! -d "$1" ]; then __pmux_fail ENOTDIR; else __pmux_fail EACCES; fi',
  '}',
  'shift',
  'case $1 in',
  '  */*)',
  '    if [ ! -e "$1" ]; then __pmux_whyof "$1"; __pmux_fail "$__pmux_why"; elif [ -d "$1" ] || [ ! -x "$1" ]; then __pmux_fail EACCES; fi ;;',
  // The PATH search, as the spawn's: a runnable file ends it; a match that is not one, or a folder that is not
  // searchable, makes the end EACCES; a link that does not resolve makes it ELOOP when no EACCES came; else the last
  // entry's reason, ENOENT or ENOTDIR. An empty entry is the folder, as for the spawn: the `:` added at the end keeps a
  // last empty entry, which sh drops.
  '  *)',
  '    (IFS=:; set -f; __pmux_r=1; __pmux_path="$PATH:"',
  '      for __pmux_d in $__pmux_path; do',
  '        __pmux_f="${__pmux_d:-.}/$1"',
  '        if [ -e "$__pmux_f" ]; then',
  '          if [ -f "$__pmux_f" ] && [ -x "$__pmux_f" ]; then exit 0; fi',
  '          __pmux_r=3',
  '        else',
  '          __pmux_whyof "$__pmux_f"',
  '          case $__pmux_why in',
  '            EACCES) __pmux_r=3 ;;',
  '            ELOOP) if [ "$__pmux_r" != 3 ]; then __pmux_r=4; fi ;;',
  '            ENOTDIR) case $__pmux_r in 1|5) __pmux_r=5 ;; esac ;;',
  '            *) case $__pmux_r in 1|5) __pmux_r=1 ;; esac ;;',
  '          esac',
  '        fi',
  '      done',
  '      exit "$__pmux_r")',
  '    case $? in 0) ;; 3) __pmux_fail EACCES ;; 4) __pmux_fail ELOOP ;; 5) __pmux_fail ENOTDIR ;; *) __pmux_fail ENOENT ;; esac ;;',
  'esac',
  'if [ -n "$__pmux_hp" ]; then export PWD="$__pmux_p"; else unset PWD; fi',
  'if [ -n "$__pmux_ho" ]; then export OLDPWD="$__pmux_o"; else unset OLDPWD; fi',
  'if [ "$__pmux_ch" = fd3 ]; then exec 3>&-; fi',
  'exec "$@"',
].join('\n');

/** The codes the sh reports. Node emits ENOENT and EACCES as an error event, and throws the others from the spawn. */
const EMITTED = new Set(['ENOENT', 'EACCES']);
const REPORTED = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP']);

export interface IFolderStart {
  file: string;
  args: string[];
  cwd: string | undefined;
  /** The stderr tag of this call, when the channel is stderr. */
  tag: string | null;
  /** The fourth pipe that the sh reports on. */
  fd3: boolean;
}

/**
 * How to start `file` with `args` in `cwd` (already resolved from AGENT_HOME_CWD), with the child's `env`. No folder: the
 * direct spawn, as before. A folder: the sh step.
 */
export const folderStart = (
  file: string,
  args: readonly string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  channel: TFailureChannel,
): IFolderStart => {
  if (cwd === undefined) return { file, args: [...args], cwd: undefined, tag: null, fd3: false };
  const tag = channel === 'stderr' ? `pmux-spawn-${randomBytes(16).toString('hex')}:` : null;
  const state = (value: string | undefined): [string, string] => (value === undefined ? ['', ''] : ['1', value]);
  return {
    file: '/bin/sh',
    args: ['-c', SCRIPT, 'sh', channel, tag ?? '', ...state(env.PWD), ...state(env.OLDPWD), absolute(cwd), file, ...args],
    cwd: '/',
    tag,
    fd3: channel === 'fd3',
  };
};

/**
 * `cwd` made absolute against the server's folder, as chdir reads a relative path, so CDPATH never applies. It is not
 * normalised: `..` after a symlink goes to the parent of the folder the symlink names, as in chdir.
 */
const absolute = (cwd: string): string => (path.isAbsolute(cwd) ? cwd : `${process.cwd()}/${cwd}`);

/** The code that the sh reported on fd 3 (the bytes it wrote), or null when it wrote none or no code of its own. */
export const fd3Failure = (written: string): string | null => (REPORTED.has(written) ? written : null);

/** The code that the sh reported on stderr: an exit of 127 and a stderr that is exactly this call's line. */
export const stderrFailure = (start: IFolderStart, exitCode: unknown, stderr: string | Buffer): string | null => {
  if (!start.tag || exitCode !== 127) return null;
  const text = Buffer.isBuffer(stderr) ? stderr.toString('utf-8') : stderr;
  if (!text.startsWith(start.tag) || !text.endsWith('\n')) return null;
  const code = text.slice(start.tag.length, -1);
  return REPORTED.has(code) ? code : null;
};

/** The error that Node's spawn gives for `code`, for the program `file` with `args`. */
export const spawnErrorOf = (code: string, file: string, args: readonly string[]): NodeJS.ErrnoException => {
  const errno = -(os.constants.errno as Record<string, number>)[code];
  if (!EMITTED.has(code)) return Object.assign(new Error(`spawn ${code}`), { errno, code, syscall: 'spawn' });
  const syscall = `spawn ${file}`;
  return Object.assign(new Error(`${syscall} ${code}`), { errno, code, syscall, path: file, spawnargs: [...args] });
};
