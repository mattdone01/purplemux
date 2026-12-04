import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS } from '@/lib/agent-side/runner-side';
import { AGENT_LIST_MAX_ENTRIES } from '@/lib/agent-side/types';
import { HOOK_FLOORS_FILENAME } from '@/lib/hook-floors';
import { HOOK_SPOOL_DROPPED_FILENAME } from '@/lib/hook-scripts';
import { drainHookSpool, HOOK_SPOOL_BAD_DIRNAME } from '@/lib/hook-spool';

// S5c-2 review r2 (1): a spool, or its bad/ folder, past the list bound (AGENT_LIST_MAX_ENTRIES) can never be listed,
// so a drain would never shrink it, in either mode. The drain treats the refusal as an overflow: one recursive rm with
// no list, the folder made again, and the entries counted as dropped, with one log line. Making 131,073 files is slow,
// so the folder's list (fs readdir, which both modes reach) reports one entry past the bound.

const logs = vi.hoisted(() => ({ lines: [] as Array<{ level: string; fields: unknown; msg: string }> }));
vi.mock('@/lib/logger', () => {
  const record = (level: string) => (fields: unknown, msg?: string) => {
    logs.lines.push({ level, fields, msg: msg ?? '' });
  };
  const logger = { trace: () => {}, debug: () => {}, info: record('info'), warn: record('warn'), error: record('error'), fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const UID = process.getuid?.() ?? 0;
let pidSeq = 70_000;
const stubCred = () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 });
let n = 0;
const cleanups: Array<() => unknown> = [];
let spool: string;

beforeEach(() => {
  spool = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-spool-'))), 'hook-spool');
  fs.mkdirSync(path.join(spool, HOOK_SPOOL_BAD_DIRNAME), { recursive: true });
  cleanups.push(() => fs.rmSync(path.dirname(spool), { recursive: true, force: true }));
  logs.lines = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setAgentSide(LOCAL_AGENT_SIDE);
});

/** The runner side in place, with a runner on the local side: service-user mode in this process. */
const useRunner = async (): Promise<void> => {
  n += 1;
  const socketPath = `\0pmux-spool-test-${process.pid}-${n}`;
  const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: stubCred, log: () => {}, timings: RUNNER_TIMINGS });
  await server.listening;
  cleanups.push(() => server.close());
  const handle = startRunner({ socketPath, log: () => {}, side: LOCAL_AGENT_SIDE, retryMs: 20 });
  cleanups.push(() => handle.stop());
  const until = Date.now() + 5_000;
  while (server.side.live === null) {
    if (Date.now() > until) throw new Error('no runner');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  setAgentSide(server.side);
};

/** The real readdir, taken before any spy: a second `overflow` must not call the first one's spy. */
const realReaddir = fsp.readdir.bind(fsp);

/** fs readdir reports one entry past the list bound for `folder`, and the real entries elsewhere. */
const overflow = (folder: string) => {
  return vi.spyOn(fsp, 'readdir').mockImplementation((async (target: fs.PathLike, options?: unknown) => {
    if (String(target) === folder) return new Array(OVER);
    return realReaddir(target, options as never);
  }) as never);
};

/** Entries the overflowed folder holds: past the bound by 7, so the count is read, not assumed. */
const OVER = AGENT_LIST_MAX_ENTRIES + 7;

const event = (at: number) => `${at}-4242-0000abcd.json`;
const spooled = (at: number) => `${JSON.stringify({ v: 1, at, session: 'tmux-w', query: 'provider=claude', body: { hook_event_name: 'Stop' } })}\n`;

describe.each([
  ['single-user mode (the local side)', async () => {}],
  ['service-user mode (through the runner)', useRunner],
] as const)('%s', (_mode, setUp) => {
  it('a spool past the list bound: one drain pass empties it (bad/ with it), counts the entries and logs once', async () => {
    await setUp();
    fs.writeFileSync(path.join(spool, event(Date.now())), spooled(Date.now()));
    fs.writeFileSync(path.join(spool, HOOK_SPOOL_BAD_DIRNAME, event(1)), spooled(1));
    // The server's floors file stays (r3 (2)): a restart after the reset still orders late events by it.
    const floors = JSON.stringify({ 'tmux-w': 123 });
    fs.writeFileSync(path.join(spool, HOOK_FLOORS_FILENAME), floors);
    overflow(spool);
    const apply = vi.fn(async () => {});
    const result = await drainHookSpool(apply, { dir: spool });
    expect(result.dropped).toBe(OVER);
    expect(result.applied).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect(fs.statSync(spool).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(spool)).toEqual([HOOK_FLOORS_FILENAME]);
    expect(fs.readFileSync(path.join(spool, HOOK_FLOORS_FILENAME), 'utf-8')).toBe(floors);
    // Nothing is left aside.
    expect(fs.readdirSync(path.dirname(spool))).toEqual(['hook-spool']);
    const lines = logs.lines.filter((line) => /more than a list reads/.test(line.msg));
    expect(lines).toHaveLength(1);
    expect(lines[0].fields).toMatchObject({ folder: 'hook-spool', dropped: OVER, max: AGENT_LIST_MAX_ENTRIES });
    // The next pass reads the folder again, and a new event replays.
    vi.restoreAllMocks();
    fs.writeFileSync(path.join(spool, event(Date.now())), spooled(Date.now()));
    expect((await drainHookSpool(apply, { dir: spool })).applied).toBe(1);
  });

  it('a bad/ past the list bound is reset with mode 0700; the spool\'s events still replay', async () => {
    await setUp();
    const badDir = path.join(spool, HOOK_SPOOL_BAD_DIRNAME);
    fs.writeFileSync(path.join(spool, event(Date.now())), spooled(Date.now()));
    // One event past the replay window: its drop adds to the overflow's count.
    fs.writeFileSync(path.join(spool, event(1_000)), spooled(1_000));
    fs.writeFileSync(path.join(badDir, event(1)), spooled(1));
    overflow(badDir);
    const apply = vi.fn(async () => {});
    const result = await drainHookSpool(apply, { dir: spool });
    expect(result.applied).toBe(1);
    expect(result.dropped).toBe(OVER + 1);
    expect(fs.readdirSync(badDir)).toEqual([]);
    expect(fs.statSync(badDir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(spool).filter((name) => name.startsWith('.'))).toEqual([]);
    expect(logs.lines.filter((line) => /bad\/ held/.test(line.msg))).toHaveLength(1);
  });

  it('a reset removes the aside folders a stopped reset left (r4)', async () => {
    await setUp();
    const leftSpool = path.join(path.dirname(spool), '.hook-spool.overflow');
    const leftBad = path.join(spool, '.bad.overflow');
    for (const left of [leftSpool, leftBad]) {
      fs.mkdirSync(path.join(left, 'deep'), { recursive: true });
      fs.writeFileSync(path.join(left, 'deep', event(1)), spooled(1));
    }
    overflow(path.join(spool, HOOK_SPOOL_BAD_DIRNAME));
    await drainHookSpool(vi.fn(async () => {}), { dir: spool });
    expect(fs.existsSync(leftBad)).toBe(false);
    overflow(spool);
    await drainHookSpool(vi.fn(async () => {}), { dir: spool });
    expect(fs.readdirSync(path.dirname(spool))).toEqual(['hook-spool']);
  });

  it('the hooks\' drop marker counts as dropped events, is logged once and removed, and is never an event', async () => {
    await setUp();
    fs.writeFileSync(path.join(spool, HOOK_SPOOL_DROPPED_FILENAME), 'xxxxx');
    const apply = vi.fn(async () => {});
    const result = await drainHookSpool(apply, { dir: spool });
    expect(result).toMatchObject({ applied: 0, dropped: 5, bad: 0, prunedTmp: 0 });
    expect(fs.existsSync(path.join(spool, HOOK_SPOOL_DROPPED_FILENAME))).toBe(false);
    expect(fs.readdirSync(path.join(spool, HOOK_SPOOL_BAD_DIRNAME))).toEqual([]);
    const lines = logs.lines.filter((line) => /dropped 5 events at the spool bound/.test(line.msg));
    expect(lines).toHaveLength(1);
    expect(lines[0].fields).toEqual({ dropped: 5 });
    // The next drain finds no marker and counts nothing.
    expect((await drainHookSpool(apply, { dir: spool })).dropped).toBe(0);
  });

  it('after the hooks\' drops, the local events left are a stale tail: none replays; a pulled remote event still does (#156 r1 (1))', async () => {
    await setUp();
    fs.writeFileSync(path.join(spool, HOOK_SPOOL_DROPPED_FILENAME), 'xx');
    const now = Date.now();
    for (const at of [now - 3_000, now - 2_000, now - 1_000]) fs.writeFileSync(path.join(spool, event(at)), spooled(at));
    const remote = `${now - 500}-r4242-0000abcd.json`;
    fs.writeFileSync(path.join(spool, remote), spooled(now - 500));
    const apply = vi.fn(async () => {});
    const result = await drainHookSpool(apply, { dir: spool, now });
    expect(result).toMatchObject({ applied: 1, dropped: 2 + 3, bad: 0 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(spool).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(logs.lines.filter((line) => /dropped the 3 local events left after the hooks' drops/.test(line.msg))).toHaveLength(1);
    // With no marker, the next local event replays as before.
    fs.writeFileSync(path.join(spool, event(Date.now())), spooled(Date.now()));
    expect((await drainHookSpool(apply, { dir: spool })).applied).toBe(1);
  });

  it('a spool with no floors file resets the same way', async () => {
    await setUp();
    overflow(spool);
    expect((await drainHookSpool(vi.fn(async () => {}), { dir: spool })).dropped).toBe(OVER);
    expect(fs.readdirSync(spool)).toEqual([]);
    expect(fs.readdirSync(path.dirname(spool))).toEqual(['hook-spool']);
  });

  it('any other list failure still throws, and nothing is removed', async () => {
    await setUp();
    fs.writeFileSync(path.join(spool, event(Date.now())), spooled(Date.now()));
    vi.spyOn(fsp, 'readdir').mockRejectedValueOnce(Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }));
    await expect(drainHookSpool(vi.fn(async () => {}), { dir: spool })).rejects.toMatchObject({ code: 'EACCES' });
    expect(fs.readdirSync(spool)).toHaveLength(2);
  });
});
