import { execFile as execFileCb, execFileSync, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { getAllPanesInfo, hasSession, listSessions, sessionPresence } from '@/lib/tmux';

// later_local_presence_unknown: the answers of a real tmux, through the server's own calls, on a socket folder of this
// test's own. Only tmux's word is absence. The fake sides of tmux-presence-agent-side.test.ts pin each text.

vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  remoteHostsInUse: async () => [],
  knownRemoteHosts: () => [],
  sessionHostOf: async () => null,
}));

const run = promisify(execFileCb);
const tmuxInstalled = (() => {
  try { execFileSync('tmux', ['-V']); return true; } catch { return false; }
})();

const saved = { dir: process.env.TMUX_TMPDIR, path: process.env.PATH };
let dir = '';
let server: ChildProcess | null = null;

const tmux = (...args: string[]) => run('tmux', ['-L', 'purple', '-f', '/dev/null', ...args]);
const newSession = (name: string) => tmux('new-session', '-d', '-s', name, 'sleep 60');
/** The three reads at once: what each says about this host. */
const reads = async (name = 'pt-a') => {
  const [presence, sessions, panes] = await Promise.all([sessionPresence(name), listSessions(), getAllPanesInfo()]);
  return { presence, sessions, panes: panes.localUnknown ? 'unknown' : [...panes.keys()] };
};
const ABSENT = { presence: 'absent', sessions: [], panes: [] };
const UNKNOWN = { presence: 'unknown', sessions: null, panes: 'unknown' };

/** A tmux server that this test started and may signal. */
const startServer = async () => {
  server = spawn('tmux', ['-L', 'purple', '-f', '/dev/null', '-D'], { stdio: 'ignore' });
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, `tmux-${process.getuid!()}`, 'purple'))).toBe(true), { timeout: 5_000 });
  await newSession('pt-a');
  return server;
};
const ended = (child: ChildProcess) => new Promise<void>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) resolve();
  else child.once('exit', () => resolve());
});

beforeEach(() => {
  // Short: a socket path has room for about 100 bytes.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptx-'));
  process.env.TMUX_TMPDIR = dir;
});

afterEach(async () => {
  process.env.PATH = saved.path;
  if (server) {
    server.kill('SIGCONT');
    server.kill('SIGKILL');
    await ended(server);
    server = null;
  } else {
    await tmux('kill-server').catch(() => {});
  }
  if (saved.dir === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = saved.dir;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!tmuxInstalled)('the three reads of this host, against a real tmux', () => {
  it('a host with no tmux server yet: absent, and both lists known and empty', async () => {
    expect(await reads()).toEqual(ABSENT);
  });

  it('a live server: present, its own lists, and another session absent', async () => {
    await newSession('pt-a');
    expect(await reads()).toEqual({ presence: 'present', sessions: ['pt-a'], panes: ['pt-a'] });
    expect(await sessionPresence('pt-other')).toBe('absent');
  });

  it('a server that was killed and left its socket: absent', async () => {
    const child = await startServer();
    child.kill('SIGKILL');
    await ended(child);
    expect(await reads()).toEqual(ABSENT);
  });

  it('the last session has just been killed: absent in every round, never unknown', async () => {
    // Measured on tmux 3.6: about one read in five comes while the server ends ("server exited unexpectedly").
    const seen = new Set<string>();
    for (let round = 0; round < 60; round += 1) {
      await newSession('pt-a');
      await tmux('kill-session', '-t', 'pt-a');
      const answer = await [
        () => sessionPresence('pt-a'),
        () => listSessions().then((list) => (list === null ? 'unknown' : `sessions ${list.length}`)),
        () => getAllPanesInfo().then((panes) => (panes.localUnknown ? 'unknown' : `panes ${panes.size}`)),
      ][round % 3]();
      seen.add(answer);
    }
    expect([...seen].sort()).toEqual(['absent', 'panes 0', 'sessions 0']);
  }, 60_000);

  it('a server that hangs: unknown for each read, also for a session that never existed', async () => {
    // The tmux client exits 0 on the timeout's SIGTERM, and Node calls that a success: it read as present, and as no session at all.
    const child = await startServer();
    child.kill('SIGSTOP');
    const [known, never, plain] = await Promise.all([reads(), sessionPresence('pt-never'), hasSession('pt-a')]);
    expect(known).toEqual(UNKNOWN);
    expect(never).toBe('unknown');
    expect(plain).toBe(false);
    await expect(LOCAL_AGENT_SIDE.exec({ file: 'tmux', args: ['-L', 'purple', 'ls'], timeoutMs: 200, maxBuffer: 1024, encoding: 'utf-8' }))
      .rejects.toMatchObject({ code: 'ETIMEDOUT', killed: true });
    child.kill('SIGCONT');
    expect(await reads()).toEqual({ presence: 'present', sessions: ['pt-a'], panes: ['pt-a'] });
  }, 30_000);

  it.skipIf(process.getuid?.() === 0)('a socket folder that refuses: unknown', async () => {
    await newSession('pt-a');
    const folder = path.join(dir, `tmux-${process.getuid!()}`);
    fs.chmodSync(folder, 0o000);
    try {
      expect(await reads()).toEqual(UNKNOWN);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  it('a tmux that does not start: unknown', async () => {
    process.env.PATH = dir;
    const answer = await reads();
    process.env.PATH = saved.path;
    expect(answer).toEqual(UNKNOWN);
  });
});
