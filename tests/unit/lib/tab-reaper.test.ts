import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultReaperDeps, hasTabId, reapTabForClose, reapTabProcesses, REAP_GRACE_MS, terminateProcesses, type ITabReaperDeps } from '@/lib/tab-reaper';
import { getDescendantPids, getTmuxServerPid, killSession } from '@/lib/tmux';
import { auditFile } from '@/lib/coordination-audit';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { filterEnviron } from '@/lib/agent-side/local-proc';
import type { IAgentProcFindRequest, IAgentProcRequest, IAgentSignalRequest } from '@/lib/agent-side/types';

const realDeps = () => defaultReaperDeps({ descendants: getDescendantPids, tmuxServerPid: getTmuxServerPid });
// In these tests the "pane" is a child of the test process, which plays the
// server; a real pane descends from the tmux server, never from the server.
const paneDeps = (): ITabReaperDeps => ({ ...realDeps(), serverDescendants: async () => [] });

const env = (...entries: string[]) => Buffer.from(entries.join('\0') + '\0');

describe('the default reaper deps (S5b2)', () => {
  afterEach(() => setAgentSide(null));

  it('send each signal through the agent side, to the pid alone', async () => {
    const sent: IAgentSignalRequest[] = [];
    setAgentSide({ ...LOCAL_AGENT_SIDE, signal: async (request) => { sent.push(request); } });
    await realDeps().kill(4242, 'SIGCONT');
    expect(sent).toEqual([{ pid: 4242, signal: 'SIGCONT' }]);
  });
});

describe('hasTabId (the pane marker, on the values the agent side filtered)', () => {
  const marker = (...entries: string[]) => filterEnviron(env(...entries), ['PMUX_TAB_ID']);
  it('matches the exact value only, any value of the name', () => {
    expect(hasTabId(marker('HOME=/h', 'PMUX_TAB_ID=tab-ab'), 'tab-ab')).toBe(true);
    expect(hasTabId(marker('PMUX_TAB_ID=tab-x', 'PMUX_TAB_ID=tab-ab'), 'tab-ab')).toBe(true);
    expect(hasTabId(marker('PMUX_TAB_ID=tab-abc'), 'tab-ab')).toBe(false);
    expect(hasTabId(marker('PMUX_TAB_ID=tab-a'), 'tab-ab')).toBe(false);
    expect(hasTabId(marker('XPMUX_TAB_ID=tab-ab'), 'tab-ab')).toBe(false);
    expect(hasTabId(marker('NOTE=PMUX_TAB_ID=tab-ab'), 'tab-ab')).toBe(false);
    expect(hasTabId(null, 'tab-ab')).toBe(false);
  });
});

describe('the default reaper deps read through the agent side (S5b2-2b)', () => {
  const sideWith = (proc: (request: IAgentProcRequest) => Promise<unknown>, procFind?: () => Promise<unknown>) => {
    const asked: IAgentProcRequest[] = [];
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => { asked.push(request); return proc(request) as never; },
      procFind: async () => (procFind ? procFind() : { matches: [], unread: 0 }) as never,
    });
    return asked;
  };
  const refused = () => Promise.reject(Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }));

  it('describe reads with the scan\'s start time, and a reused pid (gone) describes as null', async () => {
    const asked = sideWith(async (request) => (request.expectStart === '100'
      ? { pid: request.pid, gone: false, comm: 'sleep\n', argv: ['sleep', '120'] }
      : { pid: request.pid, gone: true, comm: null, argv: null }));
    expect(await realDeps().describe(4242, '100')).toEqual({ pid: 4242, comm: 'sleep', args: 'sleep 120' });
    expect(await realDeps().describe(4242, '200')).toBeNull();
    expect(asked[0]).toEqual({ pid: 4242, fields: ['comm', 'argv'], expectStart: '100' });
  });

  it('a side that refuses: unreadable, never gone (no start time, so no signal; describe keeps the target)', async () => {
    sideWith(refused, refused);
    const deps = realDeps();
    expect(await deps.startTime(4242)).toBeNull();
    expect(await deps.describe(4242, '100')).toEqual({ pid: 4242, comm: '', args: '' });
    expect(await deps.liveStart(4242)).toBeNull();
    expect(await deps.readEnv(4242, ['PMUX_TAB_ID'])).toBeNull();
    expect(await deps.processGroup(4242)).toBeNull();
    await expect(deps.procFind({})).rejects.toMatchObject({ code: 'ERUNNERUNSUPPORTED' });
  });

  it('liveStart: a gone pid, a zombie and a dead process are gone; a live one gives its start time; unreadable is null', async () => {
    for (const [answer, live] of [
      [{ gone: true, state: null, startTime: null }, 'gone'],
      [{ gone: false, state: 'Z', startTime: '100' }, 'gone'],
      [{ gone: false, state: 'X', startTime: '100' }, 'gone'],
      [{ gone: false, state: 'S', startTime: '100' }, '100'],
      [{ gone: false, state: null, startTime: null }, null],
    ] as const) {
      sideWith(async (request) => ({ pid: request.pid, ...answer }));
      expect(await realDeps().liveStart(4242)).toBe(live);
    }
  });

  // #155 review r2 (2): state and start time come from ONE read, so a process that exits between two reads is gone,
  // never unknown.
  it('liveStart asks the side once, for state and start time together', async () => {
    let reads = 0;
    const asked = sideWith(async (request) => ((reads += 1) === 1
      ? { pid: request.pid, gone: false, state: 'S', startTime: '100' }
      : { pid: request.pid, gone: true, state: null, startTime: null }));
    expect(await realDeps().liveStart(4242)).toBe('100');
    expect(asked).toEqual([{ pid: 4242, fields: ['state', 'startTime'] }]);
  });
});

// #212 r1 (3): the ancestor half of the protected set and the tmux server's pid. An unread link, or an unread tmux pid,
// makes the whole set unknown; a link that is gone ends the chain.
describe('the protected pids of the default deps (later_reap_protected_set, #212 r1 (3))', () => {
  afterEach(() => setAgentSide(null));
  const SERVER = process.pid;
  /** A parent chain SERVER -> 900 -> 800 -> 1, where `at` answers for one link instead. */
  const chain = (at?: { pid: number; answer: 'unread' | 'gone' | 'refused' }) => {
    const parents: Record<number, number> = { [SERVER]: 900, 900: 800, 800: 1 };
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => {
        if (at?.pid === request.pid && at.answer === 'refused') throw Object.assign(new Error('no runner'), { code: 'ERUNNERDOWN' });
        if (at?.pid === request.pid && at.answer === 'unread') return { pid: request.pid, gone: false, ppid: null } as never;
        if (at?.pid === request.pid && at.answer === 'gone') return { pid: request.pid, gone: true, ppid: null } as never;
        return { pid: request.pid, gone: false, ppid: parents[request.pid] ?? null } as never;
      },
    });
  };
  const deps = (tmux: () => Promise<number | null | 'unknown'>) => defaultReaperDeps({ descendants: async () => [], tmuxServerPid: tmux });

  it('every link read: the ancestors up to init and the tmux server', async () => {
    chain();
    expect(await deps(async () => 4242).protectedPids()).toEqual([900, 800, 4242]);
  });

  it('no tmux server (tmux\'s own word): the ancestors only', async () => {
    chain();
    expect(await deps(async () => null).protectedPids()).toEqual([900, 800]);
  });

  it.each(['unread', 'refused'] as const)('a link before init that is %s: the set is unknown (null), never cut short', async (answer) => {
    chain({ pid: 900, answer });
    expect(await deps(async () => 4242).protectedPids()).toBeNull();
  });

  it('the server\'s own link unread: unknown too', async () => {
    chain({ pid: SERVER, answer: 'unread' });
    expect(await deps(async () => 4242).protectedPids()).toBeNull();
  });

  it('a link that is gone ends the chain: nothing above it is the server\'s', async () => {
    chain({ pid: 900, answer: 'gone' });
    expect(await deps(async () => 4242).protectedPids()).toEqual([900, 4242]);
  });

  it.each([
    ['answers unknown', async () => 'unknown' as const],
    ['rejects', async () => { throw new Error('tmux did not answer'); }],
  ])('a tmux server pid that %s: the set is unknown (null)', async (_how, tmux) => {
    chain();
    expect(await deps(tmux).protectedPids()).toBeNull();
  });

  it('an unknown protected set: a reap signals nothing, and says why', async () => {
    chain({ pid: 900, answer: 'unread' });
    const sent: IAgentSignalRequest[] = [];
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => ({ pid: request.pid, gone: false, ppid: request.pid === SERVER ? 900 : null }) as never,
      procFind: async () => ({ matches: [{ pid: 4343, startTime: 's' }], unread: 0 }),
      signal: async (request) => { sent.push(request); },
    });
    const real = deps(async () => null);
    const result = await reapTabProcesses({ ...real, procAvailable: async () => true, descendants: async () => [4343], serverDescendants: async () => [] },
      { tabId: 'tab-t', panePid: 4343 });
    expect(sent).toEqual([]);
    expect(result).toMatchObject({ unread: 'protected-set', killed: [], survivors: [], unknown: [] });
  });
});

describe('reapTabProcesses (fake /proc)', () => {
  const fake = (opts: {
    procs: Record<number, { environ?: string[]; uid?: number; pgid?: number; ignoresTerm?: boolean; stopped?: boolean }>;
    descendants?: number[];
    proc?: boolean;
    protectedPids?: number[];
    serverDescendants?: number[];
    /** What the side's scan counts as not read (#223 r1 (2)), per call: the first call gets the first. */
    unread?: number[];
  }) => {
    const alive = new Set(Object.keys(opts.procs).map(Number));
    const starts = new Map([...alive].map((pid) => [pid, `start-${pid}`]));
    const stopped = new Set(Object.entries(opts.procs).filter(([, p]) => p.stopped).map(([pid]) => Number(pid)));
    let clock = 0;
    const signals: string[] = [];
    const deps: ITabReaperDeps = {
      procAvailable: async () => opts.proc ?? true,
      // The side's scan: its own euid (1000) only, the exact marker entry, with each start time.
      procFind: async (request) => ({
        matches: [...alive]
          .filter((pid) => (opts.procs[pid]?.uid ?? 1000) === 1000)
          .filter((pid) => !request.env || (opts.procs[pid]?.environ ?? []).includes(`${request.env.name}=${request.env.value}`))
          .map((pid) => ({ pid, startTime: starts.get(pid)! })),
        unread: opts.unread?.shift() ?? 0,
      }),
      readEnv: async (pid, names) => (alive.has(pid) && opts.procs[pid]?.environ ? filterEnviron(env(...opts.procs[pid].environ!), names) : null),
      describe: async (pid, start) => (alive.has(pid) && starts.get(pid) === start ? { pid, comm: `p${pid}`, args: `cmd ${pid}` } : null),
      descendants: async () => opts.descendants ?? [],
      processGroup: async (pid) => opts.procs[pid]?.pgid ?? pid,
      liveStart: async (pid) => (alive.has(pid) ? starts.get(pid) ?? null : 'gone'),
      startTime: async (pid) => (alive.has(pid) ? starts.get(pid) ?? null : null),
      protectedPids: async () => opts.protectedPids ?? [],
      serverDescendants: async () => opts.serverDescendants ?? [],
      kill: (pid, sig) => {
        signals.push(`${sig}:${pid}`);
        if (sig === 'SIGCONT') stopped.delete(pid);
        // A stopped job acts on SIGTERM only once continued; SIGKILL always.
        if (sig === 'SIGKILL' || (sig === 'SIGCONT' && !opts.procs[pid]?.ignoresTerm && signals.includes(`SIGTERM:${pid}`))
          || (sig === 'SIGTERM' && !opts.procs[pid]?.ignoresTerm && !stopped.has(pid))) alive.delete(pid);
      },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      selfPid: 1,
    };
    return { deps, signals, alive, starts };
  };

  // #155 review r1 (3): a target the side reads as alive but whose start time it cannot read is never signalled, and
  // it is reported as unknown: never killed, never a known survivor.
  it('a marked target whose start time turns unreadable is unknown, never signalled and never counted killed', async () => {
    const { deps, signals } = fake({ procs: { 21: { environ: ['PMUX_TAB_ID=tab-t'], ignoresTerm: true }, 22: { environ: ['PMUX_TAB_ID=tab-t'] } } });
    const real = deps.startTime;
    const realLive = deps.liveStart;
    deps.startTime = async (pid) => (pid === 21 ? null : real(pid));
    deps.liveStart = async (pid) => (pid === 21 ? null : realLive(pid));
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals.filter((s) => s.endsWith(':21'))).toEqual([]);
    expect(result.unknown.map((p) => p.pid)).toEqual([21]);
    expect(result.killed.map((p) => p.pid)).toEqual([22]);
    expect(result.survivors).toEqual([]);
    const audit = vi.fn(async () => {});
    deps.startTime = async (pid) => (pid === 21 ? null : real(pid));
    await reapTabForClose(deps, audit, { tabId: 'tab-t', session: 's-t', sessionAlive: false, panePid: null });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ unknown: [expect.objectContaining({ pid: 21 })] }));
  });

  it('terminateProcesses reports a target it cannot read as unknown, not killed', async () => {
    const { deps, signals } = fake({ procs: { 30: { ignoresTerm: true }, 31: {} } });
    const real = deps.startTime;
    const realLive = deps.liveStart;
    let reads = 0;
    // the first read (the SIGTERM check) sees the start time; every later one cannot read it
    deps.startTime = async (pid) => (pid === 30 && (reads += 1) > 1 ? null : real(pid));
    deps.liveStart = async (pid) => (pid === 30 ? null : realLive(pid));
    const done = await terminateProcesses(deps, [{ pid: 30, comm: 'a', start: 'start-30' }, { pid: 31, comm: 'b', start: 'start-31' }]);
    expect(done).toEqual({ killed: [31], survivors: [], unknown: [30] });
    expect(signals).not.toContain('SIGKILL:30');
  });

  it('SIGTERMs descendants and marked processes, SIGKILLs a survivor after the grace, and reports both', async () => {
    const { deps, signals } = fake({
      procs: {
        1: { environ: ['PMUX_TAB_ID=tab-t'] }, // the server itself: never touched
        10: { environ: ['PMUX_TAB_ID=tab-t'] }, // the pane shell: goes with the session
        11: {}, // a pane descendant without the marker (pre-story-01 child)
        20: { environ: ['PMUX_TAB_ID=tab-t'] }, // setsid'd, re-parented away
        21: { environ: ['PMUX_TAB_ID=tab-t'], ignoresTerm: true },
        30: { environ: ['PMUX_TAB_ID=tab-tx'] }, // another tab whose id extends this one
        40: { environ: ['PMUX_TAB_ID=tab-t'], uid: 0 }, // another user's process
      },
      descendants: [11],
    });
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
    expect(result.reaper).toBe('linux');
    expect(result.envMarker).toBe('present');
    expect(result.killed.map((p) => p.pid).sort()).toEqual([11, 20, 21]);
    expect(result.survivors).toEqual([]);
    expect(signals).toContain('SIGKILL:21');
    expect(signals.some((s) => /:(1|10|30|40)$/.test(s))).toBe(false);
  });

  it('S5b2: an agent-side kill that rejects (a gone or refused process) is caught, and the reap goes on', async () => {
    const { deps, signals } = fake({
      procs: { 20: { environ: ['PMUX_TAB_ID=tab-t'] }, 21: { environ: ['PMUX_TAB_ID=tab-t'] } },
    });
    const kill = deps.kill;
    deps.kill = async (pid, sig) => {
      if (pid === 20) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      await kill(pid, sig);
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
    expect(signals).toContain('SIGTERM:21');
    expect(result.killed.map((p) => p.pid)).toContain(21);
  });

  it('keepProcesses signals only the pane group and skips the marker scan', async () => {
    const { deps } = fake({
      procs: { 10: { environ: ['PMUX_TAB_ID=tab-t'] }, 11: { pgid: 10 }, 12: { pgid: 12 }, 20: { environ: ['PMUX_TAB_ID=tab-t'] } },
      descendants: [11, 12],
    });
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10, keepProcesses: true });
    expect(result.killed.map((p) => p.pid)).toEqual([11]);
  });

  it('says envMarker absent for a tab created before per-tab identity, and still reaps its descendants', async () => {
    const { deps } = fake({ procs: { 10: { environ: ['HOME=/h'] }, 11: {} }, descendants: [11] });
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
    expect(result).toMatchObject({ envMarker: 'absent', killed: [{ pid: 11 }] });
  });

  it('reports reaper unavailable without /proc and touches nothing', async () => {
    const { deps, signals } = fake({ procs: { 11: {} }, descendants: [11], proc: false });
    expect(await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 })).toEqual({ reaper: 'unavailable', envMarker: 'unknown', killed: [], survivors: [], unknown: [] });
    expect(signals).toEqual([]);
  });

  // later_reap_protected_set: a listing that failed is never an empty one.
  describe('a listing that failed (later_reap_protected_set)', () => {
    const marked = { 10: { environ: ['PMUX_TAB_ID=tab-t'] }, 11: {}, 20: { environ: ['PMUX_TAB_ID=tab-t'] } };

    it('the server\'s own processes not listed: nothing is signalled, and the result says why', async () => {
      const { deps, signals, alive } = fake({ procs: marked, descendants: [11] });
      deps.serverDescendants = async () => null;
      const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
      expect(signals).toEqual([]);
      expect([...alive].sort()).toEqual([10, 11, 20]);
      expect(result).toMatchObject({ reaper: 'linux', unread: 'protected-set', killed: [], survivors: [], unknown: [] });
    });

    it('the server\'s own processes not listed with keepProcesses: nothing is signalled either', async () => {
      const { deps, signals } = fake({ procs: { 10: {}, 11: { pgid: 10 } }, descendants: [11] });
      deps.serverDescendants = async () => null;
      expect(await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10, keepProcesses: true })).toMatchObject({ unread: 'protected-set', killed: [] });
      expect(signals).toEqual([]);
    });

    it('the pane\'s processes not listed: the marked ones are reaped, and the result is never "all gone"', async () => {
      const { deps, signals } = fake({ procs: marked });
      deps.descendants = async () => null;
      const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
      expect(result).toMatchObject({ unread: 'targets', killed: [{ pid: 20 }], survivors: [] });
      expect(signals).not.toContain('SIGTERM:11');
    });

    it.each([1, 2])('the marker scan not made (call %i): the pane\'s processes are reaped, and the result is never "all gone"', async (failing) => {
      const { deps } = fake({ procs: marked, descendants: [11] });
      const find = deps.procFind;
      let calls = 0;
      deps.procFind = async (request) => {
        calls += 1;
        if (calls === failing) throw new Error('the side cannot list');
        return find(request);
      };
      const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
      expect(result.unread).toBe('targets');
      expect(result.killed.map((p) => p.pid)).toContain(11);
    });

    it.each([[[1, 0]], [[0, 1]]])('a marker scan that could not read a process (unread %j): what it found is reaped, and the result is never "all gone"', async (unread) => {
      const { deps, signals } = fake({ procs: marked, descendants: [11], unread: [...unread] });
      const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
      expect(result.unread).toBe('targets');
      expect(result.killed.map((p) => p.pid)).toEqual(expect.arrayContaining([11, 20]));
      expect(signals).toContain('SIGTERM:20');
    });

    // Ruling (F): the pane shell's start is the marker's origin. It is read before any signal, so the late scan, after
    // the pane shell died, keeps the same bound; with no start (no pane, a stat it cannot read) the scans have none.
    it.each([
      ['the pane shell\'s start', 10 as number | null, false, 'start-10'],
      ['no bound when the pane start cannot be read', 10, true, undefined],
      ['no bound with no pane', null, false, undefined],
    ])('the marker scans carry %s as startedAfter', async (_name, panePid, startUnread, bound) => {
      const { deps } = fake({ procs: marked, descendants: [11] });
      const real = deps.startTime;
      if (startUnread) deps.startTime = async (pid) => (pid === 10 ? null : real(pid));
      const find = deps.procFind;
      const asked: IAgentProcFindRequest[] = [];
      deps.procFind = async (request) => {
        asked.push(request);
        return find(request);
      };
      await reapTabProcesses(deps, { tabId: 'tab-t', panePid });
      expect(asked).toEqual(Array(2).fill({ env: { name: 'PMUX_TAB_ID', value: 'tab-t' }, ...(bound === undefined ? {} : { startedAfter: bound }) }));
    });

    it('every list read: no unread field', async () => {
      const { deps } = fake({ procs: marked, descendants: [11] });
      expect(await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 })).not.toHaveProperty('unread');
    });

    it('a close whose reap signalled nothing because a listing failed still writes its audit line, with why', async () => {
      const { deps } = fake({ procs: marked, descendants: [11] });
      deps.serverDescendants = async () => null;
      const audit = vi.fn(async () => {});
      await reapTabForClose(deps, audit, { tabId: 'tab-t', session: 's-t', sessionAlive: true, panePid: 10 });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'tab-reap', unread: 'protected-set', killed: [] }));
    });
  });

  it('lists a process that survives even SIGKILL as a survivor', async () => {
    const { deps } = fake({ procs: { 20: { environ: ['PMUX_TAB_ID=tab-t'] } } });
    deps.kill = () => {};
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(result.survivors.map((p) => p.pid)).toEqual([20]);
  });

  it('never signals the server\'s ancestors, the tmux server, or pid 0/1, even when they carry the marker (review r1 finding 3)', async () => {
    const { deps, signals } = fake({
      procs: {
        0: { environ: ['PMUX_TAB_ID=tab-t'] },
        1: { environ: ['PMUX_TAB_ID=tab-t'] },
        5: { environ: ['PMUX_TAB_ID=tab-t'] }, // pnpm dev: the server's parent, started in the tab
        6: { environ: ['PMUX_TAB_ID=tab-t'] }, // a tmux server the server started
        20: { environ: ['PMUX_TAB_ID=tab-t'] },
      },
      protectedPids: [5, 6],
    });
    deps.selfPid = 7;
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(result.killed.map((p) => p.pid)).toEqual([20]);
    expect(signals.every((s) => s.endsWith(':20'))).toBe(true);
  });

  it('never signals the server\'s own descendants, even marked ones in the pane\'s tree (architect CONCERN: a nohup server in a tab)', async () => {
    const { deps, signals } = fake({
      procs: {
        10: { environ: ['PMUX_TAB_ID=tab-t'] }, // the pane shell
        5: { environ: ['PMUX_TAB_ID=tab-t'] }, // the server, nohup'd in the tab
        50: { environ: ['PMUX_TAB_ID=tab-t'] }, // a terminal connection the server spawned
        20: { environ: ['PMUX_TAB_ID=tab-t'] }, // the tab's own job
      },
      descendants: [5, 50, 20],
      serverDescendants: [50],
    });
    deps.selfPid = 5;
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
    expect(result.killed.map((p) => p.pid)).toEqual([20]);
    expect(signals.every((s) => s.endsWith(':20'))).toBe(true);
  });

  it('leaves a pid reused between the scan and SIGKILL alone, and lists it as killed (review r1 finding 4)', async () => {
    const { deps, signals, starts } = fake({ procs: { 21: { environ: ['PMUX_TAB_ID=tab-t'], ignoresTerm: true } } });
    const sleep = deps.sleep;
    let reused = false;
    deps.sleep = async (ms) => {
      if (!reused) {
        reused = true;
        starts.set(21, 'start-other-process'); // 21 exited; the pid now names another process
      }
      await sleep(ms);
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals).not.toContain('SIGKILL:21');
    expect(result).toMatchObject({ killed: [{ pid: 21 }], survivors: [] });
  });

  it('never SIGTERMs a pid reused between the scan and the first signal', async () => {
    const { deps, signals, starts } = fake({ procs: { 20: { environ: ['PMUX_TAB_ID=tab-t'] } } });
    const describe = deps.describe;
    deps.describe = async (pid, start) => {
      const described = await describe(pid, start);
      starts.set(pid, 'start-other-process');
      return described;
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals).toEqual([]);
    expect(result.survivors).toEqual([]);
  });

  it('HARDEST INPUT 3: a pid reused between the scan and the read (another start time) reads as gone and is never signalled', async () => {
    const procs: Parameters<typeof fake>[0]['procs'] = { 20: { environ: ['PMUX_TAB_ID=tab-t'] } };
    const { deps, signals, starts } = fake({ procs });
    const procFind = deps.procFind;
    deps.procFind = async (request) => {
      const found = await procFind(request);
      // 20 exited after the scan; the pid now names another process, without the marker.
      starts.set(20, 'start-other-process');
      procs[20] = { environ: ['HOME=/h'] };
      return found;
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals).toEqual([]);
    expect(result).toMatchObject({ killed: [], survivors: [] });
  });

  it('a scan the agent side cannot make adds no marked pid: the descendants are still reaped (unreadable, never gone)', async () => {
    const { deps, signals } = fake({ procs: { 10: { environ: ['PMUX_TAB_ID=tab-t'] }, 11: {}, 20: { environ: ['PMUX_TAB_ID=tab-t'] } }, descendants: [11] });
    deps.procFind = async () => { throw Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }); };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: 10 });
    expect(result.killed.map((p) => p.pid)).toEqual([11]);
    expect(signals.some((s) => s.endsWith(':20'))).toBe(false);
  });

  it('a marked process of another uid is never found (the side filters on its own euid)', async () => {
    const { deps, signals } = fake({ procs: { 20: { environ: ['PMUX_TAB_ID=tab-t'], uid: 0 } } });
    expect(await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null })).toMatchObject({ killed: [], survivors: [] });
    expect(signals).toEqual([]);
  });

  it('continues a stopped job so it acts on SIGTERM inside the grace (nit)', async () => {
    const { deps, signals } = fake({ procs: { 22: { environ: ['PMUX_TAB_ID=tab-t'], stopped: true } } });
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals).toEqual(['SIGTERM:22', 'SIGCONT:22']);
    expect(result.killed.map((p) => p.pid)).toEqual([22]);
  });

  it('SIGKILLs a marked process forked during the grace (one rescan)', async () => {
    const procs: Parameters<typeof fake>[0]['procs'] = { 21: { environ: ['PMUX_TAB_ID=tab-t'], ignoresTerm: true } };
    const { deps, signals, alive, starts } = fake({ procs });
    const sleep = deps.sleep;
    deps.sleep = async (ms) => {
      if (!starts.has(23)) {
        procs[23] = { environ: ['PMUX_TAB_ID=tab-t'] };
        alive.add(23);
        starts.set(23, 'start-23');
      }
      await sleep(ms);
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(signals).toContain('SIGKILL:23');
    expect(result.killed.map((p) => p.pid).sort()).toEqual([21, 23]);
  });

  it('waits up to 1 s for a SIGKILLed process to leave before calling it a survivor (nit)', async () => {
    const { deps, alive } = fake({ procs: { 21: { environ: ['PMUX_TAB_ID=tab-t'], ignoresTerm: true } } });
    const kill = deps.kill;
    let killedAt: number | null = null;
    deps.kill = (pid, sig) => {
      if (sig === 'SIGKILL') killedAt = deps.now();
      else kill(pid, sig);
    };
    const sleep = deps.sleep;
    deps.sleep = async (ms) => {
      await sleep(ms);
      if (killedAt !== null && deps.now() - killedAt >= 500) alive.delete(21);
    };
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(result).toMatchObject({ killed: [{ pid: 21 }], survivors: [] });
  });

  it('reports one line per process: control characters in comm and args become spaces (review r1 finding 5)', async () => {
    const { deps } = fake({ procs: { 20: { environ: ['PMUX_TAB_ID=tab-t'] } } });
    deps.describe = async (pid) => ({ pid, comm: 'ba\tsh', args: 'bash -c \nkilled 1\r\nok\u0085a\u2028b\u2029c' });
    const result = await reapTabProcesses(deps, { tabId: 'tab-t', panePid: null });
    expect(result.killed).toEqual([{ pid: 20, comm: 'ba sh', args: 'bash -c  killed 1  ok a b c' }]);
  });
});

describe('reapTabForClose (the close step every path runs)', () => {
  const deps = (marked: boolean): ITabReaperDeps => {
    const alive = new Set(marked ? [20] : []);
    return {
      procAvailable: async () => true,
      procFind: async () => ({ matches: [...alive].map((pid) => ({ pid, startTime: 's' })), unread: 0 }),
      readEnv: async () => ({ PMUX_TAB_ID: ['tab-t'] }),
      describe: async (pid) => ({ pid, comm: 'sleep', args: 'sleep 120' }),
      descendants: async () => [],
      processGroup: async (pid) => pid,
      liveStart: async (pid) => (alive.has(pid) ? 's' : 'gone'),
      startTime: async (pid) => (alive.has(pid) ? 's' : null),
      protectedPids: async () => [],
      serverDescendants: async () => [],
      kill: (pid) => { alive.delete(pid); },
      sleep: async () => {},
      now: () => 0,
      selfPid: 1,
    };
  };

  it('writes one tab-reap audit entry when it signalled anything, saying whether the session was alive', async () => {
    const audit = vi.fn(async () => {});
    await reapTabForClose(deps(true), audit, { tabId: 'tab-t', session: 's-t', sessionAlive: false, panePid: null });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith({
      event: 'tab-reap', tabId: 'tab-t', session: 's-t', sessionAlive: false, keepProcesses: false,
      killed: [{ pid: 20, comm: 'sleep', args: 'sleep 120' }], survivors: [], unknown: [],
    });
  });

  it('protects the pid the tmux-server source returns', async () => {
    const protectedPids = await defaultReaperDeps({ descendants: async () => [], tmuxServerPid: async () => 424242 }).protectedPids();
    expect(protectedPids).toContain(424242);
  });

  it('writes nothing when there was nothing to reap', async () => {
    const audit = vi.fn(async () => {});
    await reapTabForClose(deps(false), audit, { tabId: 'tab-t', session: 's-t', sessionAlive: true, panePid: 10 });
    expect(audit).not.toHaveBeenCalled();
  });
});

// Real processes. Each test uses a random tab id, so the exact-match scan can
// only ever find the sleeps this test started.
describe.runIf(process.platform === 'linux')('reapTabProcesses (real processes, Linux)', () => {
  const started: number[] = [];
  const children: ChildProcess[] = [];
  // Cleanup kills ONLY real pids this test started: never 0 or negative, which
  // would signal the test runner's own process group.
  const killStarted = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 1) return;
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  };
  afterEach(() => {
    for (const pid of started.splice(0)) killStarted(pid);
    for (const child of children.splice(0)) {
      // The whole detached group (pgid = the child's pid), so a job the test
      // never read a pid for still dies; never a pgid <= 1.
      if (child.pid && child.pid > 1) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      }
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }
  });

  const tabId = () => `tab-reap${Math.random().toString(36).slice(2, 10)}`;
  const pidsFile = () => path.join(os.tmpdir(), `pmux-reap-${process.pid}-${Math.random().toString(36).slice(2)}`);

  /** A "pane": a detached bash (own process group) with the tab marker, starting the given jobs. */
  const pane = async (id: string | null, script: string): Promise<{ panePid: number; pids: Record<string, number> }> => {
    const file = pidsFile();
    const child = spawn('bash', ['-c', `${script}\nwait`], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...(id ? { PMUX_TAB_ID: id } : {}), PIDS_FILE: file },
    });
    children.push(child);
    started.push(child.pid!);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8').split('\n').includes('ready')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const pids: Record<string, number> = {};
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      const match = line.match(/^([a-z-]+) (\d+)$/);
      if (!match || Number(match[2]) <= 1) continue;
      pids[match[1]] = Number(match[2]);
      started.push(Number(match[2]));
    }
    fs.rmSync(file, { force: true });
    return { panePid: child.pid!, pids };
  };

  const alive = (pid: number) => {
    try {
      const state = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8').split(') ')[1][0];
      return state !== 'Z';
    } catch {
      return false;
    }
  };

  // setsid(1) calls setsid() after exec, so for a moment its child is still in the pane's group: under load the
  // reaper could scan in that window and rightly kill it as a group member. Wait until its session (field 6 of
  // /proc/<pid>/stat) is no longer the shell's before announcing ready.
  const SETSID_CHILD = 'setsid nohup sleep 120 >/dev/null 2>&1 & echo "setsid $!" >> "$PIDS_FILE"; '
    + 'for _ in $(seq 500); do [ "$(cut -d" " -f6 /proc/$!/stat)" != "$(cut -d" " -f6 /proc/$$/stat)" ] && break; sleep 0.01; done';

  const JOBS = [
    '( sleep 120 & echo "disowned $!" >> "$PIDS_FILE"; disown )',
    SETSID_CHILD,
    'bash -c \'trap "" TERM; for i in $(seq 120); do sleep 1; done\' & echo "ignores-term $!" >> "$PIDS_FILE"',
    'echo ready >> "$PIDS_FILE"',
  ].join('\n');

  it('reaps disowned, setsid-nohup and SIGTERM-ignoring children within 4 s; another tab with a longer id survives', { timeout: 15_000 }, async () => {
    const id = tabId();
    const mine = await pane(id, JOBS);
    const other = await pane(`${id}x`, 'sleep 120 & echo "other $!" >> "$PIDS_FILE"\necho ready >> "$PIDS_FILE"');
    const t0 = Date.now();
    const reaping = reapTabProcesses(paneDeps(), { tabId: id, panePid: mine.panePid });
    // The AC: the jobs are gone within 4 s (the call itself also rescans and settles).
    const jobs = ['disowned', 'setsid', 'ignores-term'].map((name) => mine.pids[name]);
    let goneAt: number | null = null;
    while (goneAt === null && Date.now() - t0 < 10_000) {
      if (jobs.every((pid) => !alive(pid))) goneAt = Date.now();
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = await reaping;
    expect(goneAt).not.toBeNull();
    expect(goneAt! - t0).toBeLessThan(REAP_GRACE_MS + 1000);
    const killed = result.killed.map((p) => p.pid);
    for (const name of ['disowned', 'setsid', 'ignores-term']) {
      expect(killed).toContain(mine.pids[name]);
      expect(alive(mine.pids[name])).toBe(false);
    }
    expect(result.envMarker).toBe('present');
    expect(result.survivors).toEqual([]);
    expect(alive(other.pids.other)).toBe(true);
  });

  it('keepProcesses: the setsid child survives and only the pane group is killed', { timeout: 15_000 }, async () => {
    const id = tabId();
    const mine = await pane(id, `sleep 120 & echo "group $!" >> "$PIDS_FILE"\n${SETSID_CHILD}\necho ready >> "$PIDS_FILE"`);
    const result = await reapTabProcesses(paneDeps(), { tabId: id, panePid: mine.panePid, keepProcesses: true });
    const killed = result.killed.map((p) => p.pid);
    expect(killed).toContain(mine.pids.group);
    expect(killed).not.toContain(mine.pids.setsid);
    expect(alive(mine.pids.setsid)).toBe(true);
  });

  it('a pane without the marker (created before per-tab identity) still has its descendants reaped', { timeout: 15_000 }, async () => {
    const mine = await pane(null, 'sleep 120 & echo "child $!" >> "$PIDS_FILE"\necho ready >> "$PIDS_FILE"');
    const result = await reapTabProcesses(paneDeps(), { tabId: tabId(), panePid: mine.panePid });
    expect(result.envMarker).toBe('absent');
    expect(result.killed.map((p) => p.pid)).toContain(mine.pids.child);
    expect(alive(mine.pids.child)).toBe(false);
  });

  it('killSession reaps by the marker when the tab\'s session is already gone (review r1 finding 1)', { timeout: 15_000 }, async () => {
    const id = tabId();
    const mine = await pane(id, 'setsid nohup sleep 120 >/dev/null 2>&1 & echo "orphan $!" >> "$PIDS_FILE"\necho ready >> "$PIDS_FILE"');
    // The "shell exited": the pane bash is gone, its setsid child lives on.
    process.kill(mine.panePid, 'SIGKILL');
    const session = `pmux-reaper-test-no-such-session-${id}`;
    const result = await killSession(session, { tabId: id });
    expect(result?.killed.map((p) => p.pid)).toContain(mine.pids.orphan);
    expect(alive(mine.pids.orphan)).toBe(false);
    // killSession writes the audit line itself (HOME is the test's own).
    const lines = fs.readFileSync(auditFile(), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((entry) => entry.event === 'tab-reap' && entry.tabId === id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ session, sessionAlive: false });
  });

  it('S5b2-2b: an agent side that cannot read signals nothing: the marked process lives (unreadable, never gone)', { timeout: 15_000 }, async () => {
    const id = tabId();
    const mine = await pane(id, 'setsid nohup sleep 120 >/dev/null 2>&1 & echo "orphan $!" >> "$PIDS_FILE"\necho ready >> "$PIDS_FILE"');
    const refused = () => Promise.reject(Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }));
    setAgentSide({ ...LOCAL_AGENT_SIDE, proc: refused, procFind: refused });
    const result = await reapTabProcesses(paneDeps(), { tabId: id, panePid: null });
    expect(result).toMatchObject({ reaper: 'linux', killed: [], survivors: [] });
    expect(alive(mine.pids.orphan)).toBe(true);
  });

  it('protects the server\'s own parent in the real /proc sources', async () => {
    expect(await realDeps().protectedPids()).toContain(process.ppid);
  });

  it('the real sources never reap a marked process the server itself started', { timeout: 15_000 }, async () => {
    const id = tabId();
    const own = spawn('sleep', ['120'], { detached: false, stdio: 'ignore', env: { ...process.env, PMUX_TAB_ID: id } });
    children.push(own);
    started.push(own.pid!);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const result = await reapTabProcesses(realDeps(), { tabId: id, panePid: null });
    expect(result.killed.map((p) => p.pid)).not.toContain(own.pid);
    expect(alive(own.pid!)).toBe(true);
  });
});
