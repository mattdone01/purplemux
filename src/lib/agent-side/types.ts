// The agent side (S5, design §2.3): everything the server does as the agents' Unix user. With PMUX_AGENT_USER unset it
// is the local side, the same calls the server made before; in service-user mode a runner process does them (S5c).

/**
 * Changes to the environment a child starts from (S5a r1 F3): a string sets the name, null removes it. A caller never
 * passes a whole environment: in service-user mode the runner's own environment is the agents', not the server's.
 */
export type TAgentEnv = Readonly<Record<string, string | null>>;

/**
 * The environment the changes apply to, on the agent side:
 * - 'own' (the default): the side's own environment (the local side: this process's; the runner: its own);
 * - 'shell': the side's login-shell subset of it (`buildShellEnv`: HOME, USER, PATH, LANG, ..., TERM forced);
 * - `{ only }`: just the named entries of the side's own environment.
 * `childEnv` then drops the credentials, as it always did.
 */
export type TAgentEnvBase = 'own' | 'shell' | { readonly only: readonly string[] };

/** A `cwd` that names the agent side's own home (S5 brief, 09:03Z): never the server's home. */
export const AGENT_HOME_CWD = '~';

/** One command run to its end: argv, never a shell line (a caller that wants a shell passes `sh -c` itself). */
export interface IAgentExecRequest {
  file: string;
  args: readonly string[];
  /** An absolute path, or AGENT_HOME_CWD. Absent: the side's own working directory. */
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
  /** Written to stdin, which is then closed. Without it stdin is closed at once. */
  input?: string | Buffer;
  /** Past it the child is killed and the call rejects. Every caller names one (S5a r1 F3). */
  timeoutMs: number;
  /** The most bytes of stdout or stderr; past it the child is killed and the call rejects. Every caller names one. */
  maxBuffer: number;
  /** 'buffer' returns stdout and stderr as bytes. Default 'utf-8'. */
  encoding?: 'utf-8' | 'buffer';
}

export interface IAgentExecResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
}

/** The error an exec rejects with: Node's execFile error shape, so callers read `code`, `signal`, `killed` as before. */
export interface IAgentExecError extends Error {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  /**
   * The child exited 0 after the timeout's SIGTERM, so stdout is whole. The call still timed out and is no answer, except
   * to a caller that accepts a late answer (the login-shell PATH probe, #202 r1 (2)).
   */
  exitedZeroAfterTimeout?: boolean;
  /**
   * Set on a call the server gave up on at its answer deadline (a runner's ETIMEDOUT): the runner still runs it, and
   * holds one of its threads for it, until this settles, on the runner's late answer or at the end of the connection.
   * A caller that bounds its own calls in flight keeps the call's slot until then (#204 r1 (1)). The bound is per
   * connection: the end of the connection settles it, but a runner that dials again keeps the threads that are still
   * blocked (#204 r2).
   */
  held?: Promise<void>;
}

/** The `held` promise of an error (IAgentExecError.held), or null: the call is over on the agent side. */
export const heldOf = (error: unknown): Promise<void> | null => {
  const held = (error as { held?: unknown } | null)?.held;
  return held instanceof Promise ? (held as Promise<void>) : null;
};

/** A child with piped stdio that the caller reads as it runs. */
export interface IAgentProcessRequest {
  file: string;
  args: readonly string[];
  /** An absolute path, or AGENT_HOME_CWD. Absent: the side's own working directory. */
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
  /** Its own process group: `signal` then reaches the group. */
  detached?: boolean;
  /** 'ignore' gives the child no stdin. Default 'pipe'. */
  stdin?: 'pipe' | 'ignore';
}

export interface IAgentProcess {
  readonly pid: number | undefined;
  onStdout(listener: (chunk: Buffer) => void): void;
  onStderr(listener: (chunk: Buffer) => void): void;
  /** Called once, when the child ended and its stdio closed. */
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  /** A start failure (ENOENT) or a stdio error. */
  onError(listener: (error: Error) => void): void;
  write(data: string | Buffer): void;
  end(): void;
  /** Sends `signal` to the child, or to its whole group when it was started detached. */
  signal(signal: NodeJS.Signals): void;
  /** Drops this side's ends of stdout and stderr: a grandchild that holds them cannot keep the call open. */
  release(): void;
  /** Stops reading stdout and stderr until `resume`: the child blocks when its pipe fills (flow control, S5d). */
  pause(): void;
  resume(): void;
}

/** A command on a terminal: a web terminal's attach, the install shell. */
export interface IAgentPtyRequest {
  file: string;
  args: readonly string[];
  cols: number;
  rows: number;
  /** An absolute path. Absent: the agent side's own home. */
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
  /** TERM for the terminal. Default 'xterm-256color'. */
  name?: string;
}

export interface IAgentDisposable {
  dispose(): void;
}

/** The part of node-pty's IPty that the server uses. */
export interface IAgentPty {
  readonly pid: number;
  onData(listener: (data: string) => void): IAgentDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): IAgentDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
  /** Ends the terminal and frees its descriptors (node-pty's `destroy`). */
  destroy(): void;
}

export type TAgentFileKind = 'file' | 'dir' | 'symlink' | 'other';

export interface IAgentStat {
  kind: TAgentFileKind;
  size: number;
  /** The permission bits (`mode & 0o7777`). */
  mode: number;
  mtimeMs: number;
}

export interface IAgentDirEntry {
  name: string;
  kind: TAgentFileKind;
}

export interface IAgentWriteOptions {
  /** The mode of a new file. An atomic write sets it on the file it puts in place. */
  mode?: number;
  /** Write a temporary beside the file, then rename it over: a reader sees the old file or the new one, never a part. */
  atomic?: boolean;
  /** Create only: refuse (EEXIST) a file that exists. Not with `atomic`. */
  exclusive?: boolean;
}

/** The largest file `read` returns when the caller names no bound (`maxBytes`). */
export const AGENT_READ_MAX_BYTES = 8 * 1024 * 1024;

/** The `code` of the error `read` rejects with when the file holds more than `maxBytes`. */
export const AGENT_FILE_TOO_LARGE = 'agent-file-too-large';

/**
 * The most entries one list answers (S5c-2 review r1 (2)): 13 passes of the hook spool's 10,000-file bound. It bounds
 * what the server holds for one answer to about 80 MB of names at 255 characters each, on both sides.
 */
export const AGENT_LIST_MAX_ENTRIES = 131_072;
/** A folder with more entries than a list answers (`code` of the refusal). */
export const AGENT_LIST_TOO_LARGE = 'agent-list-too-large';

/**
 * The `code` of a runner's error whose own code this server does not know: a newer runner on the same PROTOCOL_VERSION
 * may send a code added after this server was built. The error carries the runner's code as `runnerCode`; a caller that
 * compares `code` sees a failure of no known kind, never a code it would read as a different one.
 */
export const AGENT_UNKNOWN_CODE = 'agent-unknown-code';

/**
 * Where `createConfined` may make its file (the S10 rules, as plain data a runner can apply): the OPENED file's real path
 * must be strictly inside the real path of one of `roots`, and in none of `denied` (each by its name and its real path)
 * unless it is strictly inside `exempt`, a folder that a denied folder holds.
 */
export interface IAgentConfinedRule {
  roots: readonly string[];
  denied?: readonly string[];
  exempt?: string;
  /** The mode of the new file; 0o600 when none is given. */
  mode?: number;
}

/** The most bytes one `tail` returns (S5b2-2 consult ruling 5): one answer fits a 1 MiB runner frame. */
export const AGENT_TAIL_MAX_BYTES = 512 * 1024;

/** The `code` of the error `tail` rejects with when the opened file is not the one `expect` names. */
export const AGENT_FILE_REPLACED = 'agent-file-replaced';

/**
 * The codes of the runner's refusal of a file call or a tail by its mount lanes (later_runner_hung_fs). They have the
 * shape of an errno name, so a server of any version carries them as a call's failure, never a broken frame:
 * - AGENT_FS_NOT_ANSWERING: a call on the mount gave no answer within the stuck bound, so the runner issues no new call
 *   there until that call ends.
 * - AGENT_FS_BUSY: no slot came free on the mount, or in the class, within the queue bound.
 */
export const AGENT_FS_NOT_ANSWERING = 'EFSHUNG';
export const AGENT_FS_BUSY = 'EFSBUSY';

/**
 * The `code` of the error `read` and `write` reject with when the file is not a regular file: a FIFO, a socket, a
 * device (#146 r1 gate). A folder keeps EISDIR. No byte is read or written.
 */
export const AGENT_NOT_REGULAR = 'agent-not-a-regular-file';

/**
 * The identity of one file: its dev, its ino and its birth time in nanoseconds (statx btime), as decimal unsigned 64-bit
 * strings (a bigint stat), so a number past 2^53 stays exact on the wire. The birth time tells apart a file put in the
 * place of a removed one under the same inode, which a file system such as ext4 gives again at once (#172 F6). It is
 * never the ctime, which an append changes. It is '0' where a stat gives no birth time: none at all, or one equal to the
 * ctime, which Node gives when statx is refused. A pin with birth '0' on either side is compared on dev and ino only.
 */
export interface IAgentFilePin {
  dev: string;
  ino: string;
  birth: string;
}

/**
 * Where `tail` may read (the S10 transcript rule, as plain data a runner can apply). The OPENED file's real path must
 * be strictly inside the real path of `root`; with `rel`, it must be exactly that real path joined with `rel`. With
 * `home`, the real path of `root` must be inside (or be) the real path of `home`, so a root swapped for a link
 * elsewhere reads nothing. A real path inside (or equal to) the real path of a `denied` folder is refused, unless it is
 * inside (or equal to) the real path of an `allowed` folder.
 *
 * With `linkHome` (S5b2-2d: a settings or credentials file that a dotfile manager links), the file may be a link: the
 * link must sit where the rule places a file. Its final target, through any chain of links, must be a file that the
 * rule admits, or a file strictly inside the real path of `linkHome` and in no denied folder; the opened file is judged,
 * so no link in the chain widens that. Any other target is refused. Without `linkHome`, a link in the file's last part
 * is never followed. Over the runner, `linkHome` must be the runner's own home (runner.ts).
 */
export interface IAgentReadRule {
  root: string;
  rel?: readonly string[];
  home?: string;
  denied?: readonly string[];
  allowed?: readonly string[];
  linkHome?: string;
}

export interface IAgentTailRequest {
  /** The first byte to read, or 'end': the last `maxBytes` bytes of the file. */
  offset: number | 'end';
  /** The most bytes to read, at most AGENT_TAIL_MAX_BYTES; a larger request rejects. 0 reads nothing (a stat). */
  maxBytes: number;
  rule: IAgentReadRule;
  /** The file the caller read before: a different dev or ino on the opened file rejects with AGENT_FILE_REPLACED. */
  expect?: IAgentFilePin;
}

/**
 * One bounded read, all of it from one opened descriptor. `size` is that descriptor's size before the read, and the read
 * never passes it: `offset + data.length === end <= size`. `end` is the only next offset a caller stores; a caller that
 * wants the rest reads again while `end < size`. An offset past `size` gives no data and the true `size`.
 */
export interface IAgentTail {
  data: Buffer;
  offset: number;
  end: number;
  size: number;
  mtimeMs: number;
  pin: IAgentFilePin;
}

/**
 * The files in the agents' home (design §2.3). Every path is absolute and normalized, with no `..` part; a call rejects
 * with the errno error fs gives (`code` ENOENT, EEXIST, ...), so a caller's checks of `code` keep their meaning on both
 * sides. The caller keeps its own path checks (S10's `segment` and `confine`); the side adds the path rule.
 */
export interface IAgentListOptions {
  fsType?: string | null;
}

export interface IAgentFiles {
  /** A text file's content (UTF-8); rejects with `code` `agent-file-too-large` past `maxBytes` (8 MiB by default). */
  read(file: string, options?: { maxBytes?: number }): Promise<string>;
  write(file: string, data: string | Buffer, options?: IAgentWriteOptions): Promise<void>;
  /** Follows a link unless `follow` is false (lstat). */
  stat(file: string, options?: { follow?: boolean }): Promise<IAgentStat>;
  /**
   * The names in a directory, each with its own kind (a link is a link). `fsType`: the type of the mount that holds it,
   * as the caller's mount table names it, null when unknown; absent, the side asks its own table. The wire carries none.
   */
  list(dir: string, options?: IAgentListOptions): Promise<IAgentDirEntry[]>;
  /**
   * The real path of `file` as the agents' user resolves it: every link followed (S5b2-2d part 5, workspace trust). The
   * path must exist; ENOENT, EACCES, ELOOP and ENOTDIR reject with their code.
   */
  realpath(file: string): Promise<string>;
  /**
   * The text of the link `file` (readlink), as stored: not resolved, and never followed (S5b2-2d part 7c-3, the diff
   * view, which shows a link as git stores it). A path that is not a link rejects EINVAL; ENOENT, EACCES and ENOTDIR
   * reject with their code.
   */
  readlink(file: string): Promise<string>;
  /** `dir`: remove an empty directory only (rmdir). `force`: a missing path is not an error. */
  rm(target: string, options?: { recursive?: boolean; force?: boolean; dir?: boolean }): Promise<void>;
  mkdir(dir: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  /** Makes `link` point at `target`; the target is stored as given. */
  symlink(target: string, link: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  chmod(target: string, mode: number): Promise<void>;
  /**
   * Makes a NEW file and writes `data` to it, judged on the opened file (S10 review r2 B): `O_CREAT | O_EXCL |
   * O_NOFOLLOW`, so it never reuses or follows a file or link already there; then the descriptor's real path must pass
   * `rule`. A refusal removes the file it made and rejects with a PathConfinementError; nothing is written.
   */
  createConfined(file: string, data: string | Buffer, rule: IAgentConfinedRule): Promise<void>;
  /**
   * A bounded read of the file `rule` admits (S5b2-2a, consult ruling): it opens `file` without following a link in its
   * last part and without waiting on a FIFO, judges the OPENED descriptor's real path against `rule`, compares its dev
   * and ino with `expect` BEFORE it reads, then reads from that same descriptor. A refusal rejects with a
   * PathConfinementError, another file with AGENT_FILE_REPLACED; neither sends a byte.
   */
  tail(file: string, request: IAgentTailRequest): Promise<IAgentTail>;
}

/**
 * A watch on one agent-side path (S5 Q2 ruling (a)). The server builds the path; a `dir` watch with `name` fires only
 * for that entry. An event carries no content: the handler re-reads through the agent side.
 */
export interface IAgentWatchRequest {
  path: string;
  kind: 'file' | 'dir';
  name?: string;
}

/**
 * The handlers of a watch. No handler runs before watch() returns, so the caller can keep the handle first; every side
 * (the local side, a runner's) keeps this rule.
 */
export interface IAgentWatchHandlers {
  /** Something changed at the path. No argument: the event's content is never used. */
  onChange: () => void;
  /** An armed watch ended (an error, the path gone, a runner restart the server cannot re-arm). */
  onLost?: () => void;
}

export interface IAgentWatch {
  /** Settles when the watch is armed; rejects with the errno error (`code` ENOENT, EACCES, ...) when it cannot be. */
  readonly ready: Promise<void>;
  /** Ends the watch; no handler runs after it. */
  close(): void;
}

/** The signals the server sends to agent processes: the tab reaper's and the pane group kill's (the set: signal.ts). */
export type TAgentSignal = 'SIGTERM' | 'SIGKILL' | 'SIGCONT';

/**
 * A signal to an agent process (S5b2): `group` sends it to the process group `pid` leads. As the purplemux user these
 * kills get EPERM, so in service-user mode the runner sends them. Rejects with EINVAL for a request that
 * `assertAgentSignal` refuses, before any kill, else with the errno error (ESRCH, EPERM).
 */
export interface IAgentSignalRequest {
  /** A process id above 1: never 0, -1 or init. */
  pid: number;
  signal: TAgentSignal;
  /** The whole process group whose leader is `pid`. */
  group?: boolean;
}

/** The fields `proc` reads of one process (S5b2-2b). `env` is the environ, filtered to the names the request gives. */
export type TAgentProcField = 'state' | 'ppid' | 'pgid' | 'startTime' | 'comm' | 'argv' | 'cwd' | 'children' | 'env';

/** The only environ names `proc` returns: the tab marker, the server's URL and the tmux socket (the reaper and the sweep). */
export const AGENT_PROC_ENV_NAMES = ['PMUX_TAB_ID', 'PMUX_URL', 'TMUX'] as const;

export type TAgentProcEnvName = (typeof AGENT_PROC_ENV_NAMES)[number];

/**
 * A closed read of one process (S5b2-2b): its /proc fields as the agent side sees them. In service-user mode the
 * runner reads them, so the reads see the agents' own processes. Rejects with EINVAL for a request that
 * `assertAgentProc` refuses, before any read; ENOSYS off Linux.
 */
export interface IAgentProcRequest {
  /** A process id above 1. */
  pid: number;
  /** The fields to read: none repeated, at least one. */
  fields: readonly TAgentProcField[];
  /** The environ names to keep; given exactly when `fields` holds 'env'. */
  env?: readonly TAgentProcEnvName[];
  /** The start time the caller read before: another start time reads as gone (a reused pid). */
  expectStart?: string;
}

/**
 * The fields asked for, each null when it cannot be read. `gone`: the pid names no process, or names another one (its
 * start time changed during the read, or differs from `expectStart`); every field is then null.
 */
export interface IAgentProc {
  pid: number;
  gone: boolean;
  state?: string | null;
  ppid?: number | null;
  pgid?: number | null;
  startTime?: string | null;
  comm?: string | null;
  argv?: string[] | null;
  cwd?: string | null;
  children?: number[] | null;
  /** Each asked name with its values in environ order (an empty list: the name is absent). */
  env?: Partial<Record<TAgentProcEnvName, string[]>> | null;
}

/** A scan of the side's processes. Absent `env`: every process of the side's own euid. */
export interface IAgentProcFindRequest {
  /** Only processes whose environ holds exactly `<name>=<value>`; no value leaves the side. */
  env?: { name: 'PMUX_TAB_ID'; value: string };
  /**
   * With `env` only: the start time (/proc/<pid>/stat field 22) of the process the marker came from (a tab's pane
   * shell). An unread process that started before it cannot hold the marker, so the scan does not count it (#223 r1 (2)).
   */
  startedAfter?: string;
}

/** One process `procFind` found, with the start time that names it. */
export interface IAgentProcMatch {
  pid: number;
  startTime: string;
}

/**
 * A scan's answer (#223 r1 (2)): the matches, and how many processes of the side's euid it could not read to the end (a
 * stat it could not read, an environ it could not read or that is over AGENT_PROC_ENVIRON_BYTES) and that could hold the
 * marker (local-proc.ts couldHoldMarker), none of them gone. Above 0, a process the scan left out may match: the list
 * is not every match.
 */
export interface IAgentProcFindResult {
  matches: IAgentProcMatch[];
  unread: number;
}

/** How a side runs a scan: the runner's own bound, from its finds row (thread-budgets.ts). The server passes none. */
export interface IAgentProcFindOptions {
  /** The most environ reads at one time; default AGENT_PROC_FIND_ENVIRON_AT_ONCE. */
  environAtOnce?: number;
}

export interface IAgentSide {
  /** 'none': nothing is installed, and every call refuses (agent-side/refusing.ts). */
  readonly kind: 'local' | 'runner' | 'none';
  /**
   * Whether a call can reach an agent now: always for the local side, never for the refusing side, and for the runner
   * side only while a runner that sent its hello is connected. A field read, never a call (the health route, S5f).
   */
  isLive(): boolean;
  exec(request: IAgentExecRequest): Promise<IAgentExecResult>;
  process(request: IAgentProcessRequest): IAgentProcess;
  pty(request: IAgentPtyRequest): IAgentPty;
  /** Rejects with the errno error (ESRCH, EPERM) as `process.kill` throws it; EINVAL for a request it refuses. */
  signal(request: IAgentSignalRequest): Promise<void>;
  readonly files: IAgentFiles;
  watch(request: IAgentWatchRequest, handlers: IAgentWatchHandlers): IAgentWatch;
  /** The fields of one process; rejects EINVAL for a request it refuses, ENOSYS off Linux. */
  proc(request: IAgentProcRequest): Promise<IAgentProc>;
  /**
   * The processes owned by the side's own euid (never the side's own pid, never a pid below 2), in ascending pid order,
   * and the count of them it could not read. Rejects E2BIG past AGENT_PROC_FIND_MAX matches.
   */
  procFind(request: IAgentProcFindRequest, options?: IAgentProcFindOptions): Promise<IAgentProcFindResult>;
}
