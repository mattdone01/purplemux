import { execFile, execFileSync, spawn, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_ORPHAN_SCAN_SCRIPT, REMOTE_PROC_HELPERS, REMOTE_PROVIDER_SCRIPT, REMOTE_REAP_SCRIPT, parseRemoteOrphanScan,
  parseRemoteProviderObservation, parseRemoteReap,
} from '@/lib/remote-host';

// later_remote_children_partial: the remote scripts read a process's children with one helper, kids_read, the shell twin
// of childrenOf (#218): a thread whose children file cannot be opened while its thread dir is there is unknown, never
// left out; a thread that exited during the pass starts the pass again, at most 3 times. The remote reap reads the tmux
// server pid with the one no_server rule: any other tmux failure is an unknown protected set, and nothing is signalled.

const linux = process.platform === 'linux';

/** Runs `script` with `sh -s`, the way ssh runs a remote script, and returns stdout. */
const runSh = (script: string, args: string[] = [], env: NodeJS.ProcessEnv = process.env): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn('sh', ['-s', '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out));
    child.stdin.end(script);
  });

describe.skipIf(!linux)('kids_read on a fake process dir', () => {
  let root = '';
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-kids-')); });
  afterEach(() => {
    // A mode-000 file is removed after its dir is made writable again.
    fs.chmodSync(root, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A fake /proc/<pid>: one task dir per thread, each with its children file (null: no file). */
  const proc = (threads: Record<string, string | null>): string => {
    const base = path.join(root, '42');
    for (const [tid, children] of Object.entries(threads)) {
      fs.mkdirSync(path.join(base, 'task', tid), { recursive: true });
      if (children !== null) fs.writeFileSync(path.join(base, 'task', tid, 'children'), children);
    }
    return base;
  };

  /** kids_read's answer: `rc=<0|1> k=<children, one space each>`, and any extra shell after the helpers. */
  const kids = async (base: string, extra = ''): Promise<{ rc: number; kids: number[] }> => {
    const out = await runSh(`${REMOTE_PROC_HELPERS}${extra}\nkids_read "$1"; echo "rc=$? k=$k"\n`, [base]);
    const m = /rc=(\d+) k=(.*)$/m.exec(out);
    if (!m) throw new Error(`no answer: ${out}`);
    return { rc: Number(m[1]), kids: m[2].trim().split(/\s+/).filter(Boolean).map(Number).sort((a, b) => a - b) };
  };

  it('every thread read: the union of their children files', async () => {
    expect(await kids(proc({ 42: '50 52 ', 43: '', 44: '51 ' }))).toEqual({ rc: 0, kids: [50, 51, 52] });
  });

  it('a text that does not end with the kernel\'s separator stopped part way: unknown, never a short list', async () => {
    expect((await kids(proc({ 42: '50 52 ', 43: '51 5' }))).rc).toBe(1);
  });

  // The limit (#220 r1 (7)): sh's read gives the same status for a read error and for the end of the file (dash,
  // busybox), so an error before the first byte reads as no children. Here the "file" is a dir: it opens, and reads fail.
  it('limit: a read error before the first byte reads as an empty file', async () => {
    const base = proc({ 42: '50 ', 43: null });
    fs.mkdirSync(path.join(base, 'task', '43', 'children'));
    expect(await kids(base)).toEqual({ rc: 0, kids: [50] });
  });

  it('a process that is gone has no children', async () => {
    expect(await kids(path.join(root, '99'))).toEqual({ rc: 0, kids: [] });
  });

  it('a kernel with no children file (CONFIG_PROC_CHILDREN off): unknown', async () => {
    expect((await kids(proc({ 42: null, 43: null }))).rc).toBe(1);
  });

  // Root reads a mode-000 file, so this case runs only as another user.
  it.skipIf(process.getuid?.() === 0)('a children file that cannot be opened while its thread is there: unknown, never the other thread\'s list', async () => {
    const base = proc({ 42: '50 ', 43: '51 ' });
    fs.chmodSync(path.join(base, 'task', '43', 'children'), 0o000);
    expect((await kids(base)).rc).toBe(1);
  });

  // The test's kid_line opens the file as kids_read's own does, after it acts out the exit the kernel would make when
  // a thread whose file matches `pattern` is read.
  const exitingThread = (pattern: string, onRead: string) => `
kid_line() {
  case "$1" in ${pattern}) ${onRead} ;; esac
  { command exec 3< "$1"; } 2>/dev/null || return 1
  r=; IFS= read -r r <&3; exec 3<&-
  case "$r" in ''|*' ') return 0 ;; esac
  return 1
}`;
  /** The same, with a read that works: the exit is acted out after the file is read, as the kernel can order it. */
  const exitingAfterRead = (pattern: string, onRead: string) => `
kid_line() {
  { command exec 3< "$1"; } 2>/dev/null || return 1
  r=; IFS= read -r r <&3; exec 3<&-
  case "$1" in ${pattern}) ${onRead} ;; esac
  return 0
}`;

  it('the helper\'s kid_line is the one these tests act out (a change to it changes them)', () => {
    expect(REMOTE_PROC_HELPERS).toContain(`kid_line() {
  { command exec 3< "$1"; } 2>/dev/null || return 1
  r=; IFS= read -r r <&3; exec 3<&-
  case "$r" in ''|*' ') return 0 ;; esac
  return 1
}`);
  });

  it('a thread that exits while it is read: its child moved to a sibling, so the pass starts again and finds it', async () => {
    const base = proc({ 42: '50 ', 43: '51 ' });
    // The exit: thread 43's dir goes, and the kernel gives its child 51 to thread 42, which was read before it.
    const onRead = `rm -r "$(dirname "$1")"; printf '50 51 ' > "${base}/task/42/children"; return 1`;
    expect(await kids(base, exitingThread('*/task/43/children', onRead))).toEqual({ rc: 0, kids: [50, 51] });
  });

  // #220 r1 (1), measured on the real kernel: an exiting thread's file opens and reads empty, its child already moved.
  it('a thread that reads empty as it exits: its dir is gone at the end of the pass, so the pass starts again', async () => {
    const base = proc({ 42: '50 ', 43: '51 ' });
    const onRead = `r=; rm -r "$(dirname "$1")"; printf '50 51 ' > "${base}/task/42/children"`;
    expect(await kids(base, exitingAfterRead('*/task/43/children', onRead))).toEqual({ rc: 0, kids: [50, 51] });
  });

  it('a process that ends after its threads are read: no children', async () => {
    const base = proc({ 42: '50 ', 43: '51 ' });
    expect(await kids(base, exitingAfterRead('*/task/43/children', `rm -r "${base}"`))).toEqual({ rc: 0, kids: [] });
  });

  it('a thread exits in every pass: unknown after 3 passes', async () => {
    const base = proc({ 42: '50 ', 43: '51 ' });
    // Each read of a thread other than 42 ends it and starts the next one, so no pass reads every thread.
    const onRead = `n=$(cat "${root}/passes" 2>/dev/null || echo 0); echo $((n + 1)) > "${root}/passes"
    t=$(basename "$(dirname "$1")"); rm -r "$(dirname "$1")"
    mkdir "${base}/task/$((t + 1))"; printf '51 ' > "${base}/task/$((t + 1))/children"; return 1`;
    const read = await kids(base, exitingThread('*/task/42/children) ;; *', onRead));
    expect(read.rc).toBe(1);
    expect(fs.readFileSync(path.join(root, 'passes'), 'utf-8').trim()).toBe('3');
  });
});

describe('parseRemoteReap: the unread line', () => {
  it.each(['targets', 'protected-set'] as const)('`unread\\t%s` is carried', (unread) => {
    expect(parseRemoteReap(`marker\tpresent\nunread\t${unread}\nsession\tgone\n`)).toMatchObject({ unread });
  });

  it('no unread line: no field; an unknown value is no field either', () => {
    expect(parseRemoteReap('marker\tpresent\nsession\tgone\n')).not.toHaveProperty('unread');
    expect(parseRemoteReap('marker\tpresent\nunread\tsomething\nsession\tgone\n')).not.toHaveProperty('unread');
  });
});

describe.skipIf(!linux)('the remote reap reads the tmux server pid with the no_server rule (fake tmux)', { timeout: 20_000 }, () => {
  let bin = '';
  let marked: ChildProcess | null = null;
  const tab = `tab-rcp${randomBytes(4).toString('hex')}`;

  beforeEach(() => { bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-fake-tmux-')); });
  afterEach(() => {
    if (marked?.pid) { try { process.kill(marked.pid, 'SIGKILL'); } catch { /* gone */ } }
    marked = null;
    fs.rmSync(bin, { recursive: true, force: true });
  });

  /** A tmux on PATH that answers every call with `stderr` and exit 1. */
  const fakeTmux = (stderr: string) => {
    const file = path.join(bin, 'tmux');
    fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${stderr}' >&2\nexit 1\n`);
    fs.chmodSync(file, 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
  };

  /** A process that carries the tab's marker, as a tab's background job does. */
  const startMarked = async () => {
    marked = spawn('sleep', ['30'], { env: { ...process.env, PMUX_TAB_ID: tab }, stdio: 'ignore' });
    await vi.waitFor(() => expect(fs.readFileSync(`/proc/${marked!.pid}/environ`, 'utf-8')).toContain(`PMUX_TAB_ID=${tab}`));
    return marked.pid!;
  };
  const alive = (pid: number) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]);
    } catch {
      return false;
    }
  };

  it('a tmux failure that is no "no server": the protected set is unknown, nothing is signalled, and the reap says so', async () => {
    const pid = await startMarked();
    const out = await runSh(REMOTE_REAP_SCRIPT, ['pmux-fake', 'pt-ws-x-pane-p-' + tab, tab, '0', ''],
      fakeTmux('error connecting to /tmp/tmux-1000/pmux-fake (Permission denied)'));
    expect(out).toContain('unread\tprotected-set\n');
    expect(out).not.toMatch(/^killed\t/m);
    expect(alive(pid)).toBe(true);
    expect(parseRemoteReap(out)).toMatchObject({ unread: 'protected-set', killed: [], survivors: [] });
  });

  it.each([
    ['no server running on /tmp/tmux-1000/pmux-fake'],
    ['error connecting to /tmp/tmux-1000/pmux-fake (No such file or directory)'],
  ])('tmux\'s own "%s": no server, and the marked process is reaped', async (stderr) => {
    const pid = await startMarked();
    const out = await runSh(REMOTE_REAP_SCRIPT, ['pmux-fake', 'pt-ws-x-pane-p-' + tab, tab, '0', ''], fakeTmux(stderr));
    expect(out).not.toContain('unread\t');
    expect(out).toMatch(new RegExp(`^killed\\t${pid}\\t`, 'm'));
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });
  const NO_SERVER = `printf '%s\\n' 'no server running on /tmp/tmux-1000/pmux-fake' >&2; exit 1`;
  /**
   * A tmux on PATH that answers by the call: the server pid read, the pane pid read and has-session each run their own
   * shell; any other call is "no server". Each call is counted in `calls/<kind>`.
   */
  const fakeTmuxBy = (answers: { pid?: string; pane?: string; has?: string }) => {
    fs.mkdirSync(path.join(bin, 'calls'));
    const count = (kind: string) => `n=$(cat '${bin}/calls/${kind}' 2>/dev/null || echo 0); echo $((n + 1)) > '${bin}/calls/${kind}'`;
    const file = path.join(bin, 'tmux');
    fs.writeFileSync(file, `#!/bin/sh
case "$*" in
  *'#{pid}'*) ${count('pid')}; ${answers.pid ?? NO_SERVER} ;;
  *'#{pane_pid}'*) ${count('pane')}; ${answers.pane ?? NO_SERVER} ;;
  *has-session*) ${count('has')}; ${answers.has ?? NO_SERVER} ;;
  *) ${NO_SERVER} ;;
esac
`);
    fs.chmodSync(file, 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
  };
  const calls = (kind: string) => Number(fs.readFileSync(path.join(bin, 'calls', kind), 'utf-8').trim());
  const reap = (env: NodeJS.ProcessEnv, script = REMOTE_REAP_SCRIPT) =>
    runSh(script, ['pmux-fake', 'pt-ws-x-pane-p-' + tab, tab, '0', ''], env);

  it.each([
    ['an empty pid', `exit 0`],
    ['a pid that is not a number', `printf 'abc\\n'; exit 0`],
  ])('#220 r1 (3): tmux exits 0 with %s: the protected set is unknown, and the marked process lives', async (_name, answer) => {
    const pid = await startMarked();
    const out = await reap(fakeTmuxBy({ pid: answer }));
    expect(parseRemoteReap(out)).toMatchObject({ unread: 'protected-set', killed: [], survivors: [] });
    expect(alive(pid)).toBe(true);
  });

  /** The pid read says the server exited for its first `times` calls, then runs `then`. */
  const exitedThen = (times: number, then: string) =>
    `[ "$(cat '${bin}/calls/pid')" -le ${times} ] && { printf 'server exited unexpectedly\\n' >&2; exit 1; }; ${then}`;

  it('#220 r1 (4): "server exited unexpectedly" is asked again; then tmux\'s "no server" reaps', async () => {
    const pid = await startMarked();
    const env = fakeTmuxBy({ pid: exitedThen(2, NO_SERVER) });
    const out = await reap(env);
    expect(calls('pid')).toBe(3);
    expect(out).not.toContain('unread\t');
    expect(out).toMatch(new RegExp(`^killed\\t${pid}\\t`, 'm'));
  });

  it('#220 r1 (4): a server that exits on every ask is unknown after 4 reads, and nothing is signalled', async () => {
    const pid = await startMarked();
    const out = await reap(fakeTmuxBy({ pid: exitedThen(99, NO_SERVER) }));
    expect(calls('pid')).toBe(4);
    expect(parseRemoteReap(out)).toMatchObject({ unread: 'protected-set', killed: [] });
    expect(alive(pid)).toBe(true);
  });

  it.each([
    ['tmux says it is there', 'exit 0', { sessionGone: false }, false],
    ['can\'t find session', `printf "can't find session: =x\\n" >&2; exit 1`, { sessionGone: true }, false],
    ['no server', NO_SERVER, { sessionGone: true }, false],
    ['another failure', `printf 'error connecting to /tmp/tmux-1000/pmux-fake (Permission denied)\\n' >&2; exit 1`, { sessionGone: false, sessionUnknown: true }, true],
  ])('#220 r1 (5): the last has-session, %s', async (_name, has, expected, unknown) => {
    await startMarked();
    const out = await reap(fakeTmuxBy({ has }));
    const result = parseRemoteReap(out);
    expect(result).toMatchObject(expected);
    if (!unknown) expect(result).not.toHaveProperty('sessionUnknown');
    expect(out).toContain(`session\t${unknown ? 'unknown' : expected.sessionGone ? 'gone' : 'present'}\n`);
  });

  it('#220 r1 (6): a host with no /proc is `unread\ttargets`; the protected set is read, so the line is targets', async () => {
    expect(REMOTE_REAP_SCRIPT.split('[ -r /proc/self/stat ]')).toHaveLength(2);
    const noProc = REMOTE_REAP_SCRIPT.replace('[ -r /proc/self/stat ]', '[ -r /nonexistent-proc/self/stat ]');
    const out = await reap(fakeTmuxBy({}), noProc);
    expect(parseRemoteReap(out)).toMatchObject({ unread: 'targets' });
  });

  it.each([
    ['a failure that is not "no server" or "can\'t find"', `printf 'error connecting to /tmp/tmux-1000/pmux-fake (Permission denied)\\n' >&2; exit 1`, 'targets'],
    ['an answer that is not a pid', `printf 'abc\\n'; exit 0`, 'targets'],
    ['can\'t find session', `printf "can't find session: =x\\n" >&2; exit 1`, undefined],
  ])('the pane pid read, %s', async (_name, pane, unread) => {
    const pid = await startMarked();
    const out = await reap(fakeTmuxBy({ pane }));
    const result = parseRemoteReap(out);
    expect(result.unread).toBe(unread);
    // The marker scan still reaps the marked process.
    expect(out).toMatch(new RegExp(`^killed\\t${pid}\\t`, 'm'));
  });
});

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// /proc cannot be made unreadable here, so these runs replace kids_read, after the helpers, with one that cannot read:
// the rest of each script runs for real against a throwaway tmux socket.
describe.skipIf(!linux || !hasTmux)('a children list the walk cannot read, in the real scripts', { timeout: 30_000 }, () => {
  const run = promisify(execFile);
  const sock = `pmux-rcp-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tab = `tab-rcp${randomBytes(4).toString('hex')}`;
  const session = `pt-ws-rcp-pane-p-${tab}`;
  const unreadable = (script: string) => {
    expect(script.split(REMOTE_PROC_HELPERS)).toHaveLength(2);
    return script.replace(REMOTE_PROC_HELPERS, `${REMOTE_PROC_HELPERS}kids_read() { return 1; }\n`);
  };

  afterEach(async () => {
    await run('tmux', ['-L', sock, 'kill-server']).catch(() => {});
  });

  const startPane = async () => {
    await run('tmux', ['-L', sock, '-f', '/dev/null', 'new-session', '-d', '-s', session, '-x', '80', '-y', '24',
      `env PMUX_TAB_ID=${tab} sh -c 'sleep 30 & wait'`]);
    const { stdout } = await run('tmux', ['-L', sock, 'display-message', '-p', '-t', `=${session}:`, '#{pane_pid}']);
    const pane = Number(stdout.trim());
    // The pane's marked sleep runs before the script does.
    await vi.waitFor(() => {
      const kids = fs.readFileSync(`/proc/${pane}/task/${pane}/children`, 'utf-8').trim().split(/\s+/).filter(Boolean);
      expect(kids.some((pid) => fs.readFileSync(`/proc/${pid}/comm`, 'utf-8').trim() === 'sleep')).toBe(true);
    }, { timeout: 5_000, interval: 50 });
    return pane;
  };

  it('the reap: the pane\'s descendants unread is `unread\ttargets`; the marked processes are still reaped', async () => {
    await startPane();
    const out = await runSh(unreadable(REMOTE_REAP_SCRIPT), [sock, session, tab, '0', '']);
    expect(out).toContain('unread\ttargets\n');
    const reap = parseRemoteReap(out);
    expect(reap).toMatchObject({ unread: 'targets', sessionGone: true });
    // The marked sleep is found by the marker scan, not by the walk.
    expect(reap.killed.map((p) => p.comm)).toContain('sleep');
  });

  it('the orphan scan: a children list it cannot read is a tree that was not read', async () => {
    await startPane();
    const url = 'http://origin-test:1';
    expect(parseRemoteOrphanScan(await runSh(unreadable(REMOTE_ORPHAN_SCAN_SCRIPT), [sock, url]))).toMatchObject({
      tree: { complete: false, reason: 'process table unreadable' },
    });
    // Control: the same tree read for real is complete.
    expect(parseRemoteOrphanScan(await runSh(REMOTE_ORPHAN_SCAN_SCRIPT, [sock, url]))).toMatchObject({ tree: { complete: true } });
  });

  it('the provider walk: a children list it cannot read is unknown, never absent', async () => {
    await startPane();
    const observed = parseRemoteProviderObservation(await runSh(unreadable(REMOTE_PROVIDER_SCRIPT), [sock, session, 'claude']));
    expect(observed).toEqual({ state: 'unknown', reason: 'process table unreadable' });
    // Control: the same pane read for real has no claude in it.
    expect(parseRemoteProviderObservation(await runSh(REMOTE_PROVIDER_SCRIPT, [sock, session, 'claude']))).toMatchObject({ state: 'absent' });
  });
});
