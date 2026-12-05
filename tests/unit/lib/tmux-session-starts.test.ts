import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecRequest, IAgentProc, IAgentProcRequest } from '@/lib/agent-side/types';
import {
  forgetLoadedSessionStarts, recordedSessionStart, recordSessionStarts, SESSION_CREATED_SLACK_MS, sessionStartsSince, ticksOfWallMs,
} from '@/lib/tab-start-bound';
import { backfillSessionStarts, createSession, sessionLiveStarts } from '@/lib/tmux';

// #223 r2: the start of a local session, from tmux and the agent side. A session's panes are read with `list-panes -s`
// (every pane of every window), the backfill reads every session with one `list-panes -a`, and a session just made
// gets its record.

const mockHome = vi.hoisted(() => ({ value: '' }));
/** The boot, fixed: hostBootMs() is Date.now() less the uptime, so two reads of it differ by up to a second. */
const BOOT_MS = vi.hoisted(() => 1_700_000_000_000);
vi.mock('@/lib/lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/lock')>()),
  hostBootMs: () => BOOT_MS,
}));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});

/** session_created of the fake sessions: an hour after the boot, in whole seconds. */
const CREATED_SEC = Math.floor((BOOT_MS + 3_600_000) / 1000);
const CREATED_TICKS = ticksOfWallMs(CREATED_SEC * 1000, SESSION_CREATED_SLACK_MS, BOOT_MS);

/**
 * A fake side: tmux answers `panes` for list-panes, and each pane's start time is `starts[pid]` (missing: unreadable).
 * A read waits for `gate` when one is given.
 */
const fakeSide = (panes: string[], starts: Record<number, string>, gate?: Promise<void>) => {
  const execs: string[][] = [];
  let procReads = 0;
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    exec: async (request: IAgentExecRequest) => {
      execs.push([...request.args]);
      if (request.args.includes('list-panes')) return { stdout: panes.map((line) => `${line}\n`).join(''), stderr: '' };
      return { stdout: '', stderr: '' };
    },
    proc: async (request: IAgentProcRequest) => {
      procReads += 1;
      if (gate) await gate;
      return { pid: request.pid, gone: false, startTime: starts[request.pid] ?? null } as IAgentProc;
    },
  });
  return { execs, listPanes: () => execs.filter((args) => args.includes('list-panes')), procReads: () => procReads };
};

const line = (session: string, pid: number, created = CREATED_SEC) => `${session}\t${pid}\t${created}`;

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-session-starts-tmux-'));
  forgetLoadedSessionStarts();
});

afterEach(async () => {
  setAgentSide(null);
  forgetLoadedSessionStarts();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('sessionLiveStarts: one list-panes -s read of the session, then each pane\'s start', () => {
  it('the oldest pane start of every window, and session_created as ticks', async () => {
    const side = fakeSide([line('pt-a', 4001), line('pt-a', 4002), line('pt-a', 4003)], { 4001: '900', 4002: '700', 4003: '800' });
    expect(await sessionLiveStarts('pt-a')).toEqual({ oldestPane: '700', created: CREATED_TICKS });
    expect(side.listPanes()).toEqual([expect.arrayContaining(['list-panes', '-s', '-t', '=pt-a'])]);
  });

  it('a pane whose start cannot be read is left out; a line of another session is too', async () => {
    fakeSide([line('pt-a', 4001), line('pt-a', 4002), line('pt-b', 4009)], { 4002: '700', 4009: '1' });
    expect(await sessionLiveStarts('pt-a')).toEqual({ oldestPane: '700', created: CREATED_TICKS });
  });

  it('tmux gives no line: nothing is known', async () => {
    fakeSide([], {});
    expect(await sessionLiveStarts('pt-a')).toEqual({ oldestPane: null, created: null });
  });
});

describe('backfillSessionStarts: one list-panes -a read, and only missing records', () => {
  it('records each live session that has none, as the earlier of its oldest pane and session_created', async () => {
    await recordSessionStarts(new Map([['pt-kept', '5']]));
    // pt-two's first pane ended: its oldest pane now is later than session_created
    const side = fakeSide(
      [line('pt-kept', 4100), line('pt-two', 4201), line('pt-two', 4202), line('pt-unread', 4300)],
      { 4100: '1', 4201: '99999999', 4202: '88888888' },
    );
    expect(await backfillSessionStarts()).toBe(2);
    expect(side.listPanes()).toEqual([expect.arrayContaining(['list-panes', '-a'])]);
    expect(recordedSessionStart('pt-kept')).toBe('5');
    expect(recordedSessionStart('pt-two')).toBe(CREATED_TICKS);
    expect(recordedSessionStart('pt-unread')).toBe(CREATED_TICKS);
  });

  it('a session whose panes give nothing and whose session_created is missing is left without a record', async () => {
    fakeSide(['pt-x\t4400\t'], {});
    expect(await backfillSessionStarts()).toBe(0);
    expect(recordedSessionStart('pt-x')).toBeNull();
  });

  it('tmux gives no list: no record, but the store is marked for this boot (#223 r3 (1))', async () => {
    fakeSide([], {});
    expect(sessionStartsSince()).toBeNull();
    expect(await backfillSessionStarts()).toBe(0);
    expect(sessionStartsSince()).not.toBeNull();
  });

  // #223 r3 (4): the backfill reads the list, then the pane starts; a create may record its own start in between.
  it('a create that records its start between the backfill\'s list and its write keeps its record', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const side = fakeSide([line('pt-race', 4600)], { 4600: '99' }, gate);
    const backfill = backfillSessionStarts();
    // the backfill first writes the boot mark to disk, then lists, then reads: wait for its first read, at most 5 s
    const until = Date.now() + 5_000;
    while (side.procReads() === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(side.procReads()).toBe(1);
    await recordSessionStarts(new Map([['pt-race', '777']]));
    release();
    await backfill;
    expect(recordedSessionStart('pt-race')).toBe('777');
  });
});

describe('createSession records the pane shell\'s start', () => {
  it('a local session just made: its pane start is the record', async () => {
    fakeSide([line('pt-new', 4500)], { 4500: '777' });
    await createSession('pt-new', 80, 24);
    expect(recordedSessionStart('pt-new')).toBe('777');
  });

  // #223 r3 (2): a revival makes the session again; its later start never replaces the earlier record of this boot.
  it('a session made again keeps the earlier record of this boot', async () => {
    await recordSessionStarts(new Map([['pt-new', '500']]));
    fakeSide([line('pt-new', 4500)], { 4500: '777' });
    await createSession('pt-new', 80, 24);
    expect(recordedSessionStart('pt-new')).toBe('500');
  });

  it('a pane start that cannot be read: session_created as ticks', async () => {
    fakeSide([line('pt-new', 4500)], {});
    await createSession('pt-new', 80, 24);
    expect(recordedSessionStart('pt-new')).toBe(CREATED_TICKS);
  });

  it('no answer from tmux: no record, and the create still succeeds', async () => {
    fakeSide([], {});
    await expect(createSession('pt-new', 80, 24)).resolves.toEqual({ cwdFallback: false });
    expect(recordedSessionStart('pt-new')).toBeNull();
  });
});
