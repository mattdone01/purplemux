import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// S5b2: the Claude sessions-dir watches go through the agent side. A refused or lost watch leaves the map, and the
// next sync (60 s) re-arms it; stop closes every handle.

const proc = vi.hoisted(() => ({ children: [] as number[] | null, args: null as string | null, held: null as Promise<void> | null, state: 'gone' as 'running' | 'gone' | 'unknown' }));
/** Real time, whatever timers a test fakes. */
const realDelay = promisify(setTimeout);
const { home, workspaceHome } = vi.hoisted(() => {
  const base = `${process.env.TMPDIR ?? '/tmp'}/claude-session-watch-${process.pid}`;
  return { home: `${base}/home`, workspaceHome: `${base}/ws-home` };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => home }, homedir: () => home };
});
vi.mock('@/lib/workspace-home', () => ({ listWorkspaceClaudeHomesOrFail: async () => [workspaceHome] }));
vi.mock('@/lib/process-utils', () => ({
  readChildPids: async () => { await proc.held; return proc.children; },
  getProcessArgs: async () => proc.args,
  getProcessCwd: async () => null,
  processState: async () => proc.state,
}));

const { claudeRunState, watchSessionsDir } = await import('@/lib/providers/claude/session-detection');

interface IArmed { request: IAgentWatchRequest; handlers: IAgentWatchHandlers; closed: boolean }

const fakeSide = (refuse: (request: IAgentWatchRequest) => boolean = () => false) => {
  const armed: IArmed[] = [];
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    watch: (request, handlers) => {
      const entry: IArmed = { request, handlers, closed: false };
      armed.push(entry);
      const ready = refuse(request) ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : Promise.resolve();
      return { ready, close: () => { entry.closed = true; } };
    },
  });
  return armed;
};

const sessionsOf = (h: string) => path.join(h, h === home ? '.claude' : '', 'sessions');

beforeEach(async () => {
  proc.children = [];
  proc.args = null;
  proc.held = null;
  proc.state = 'gone';
  await fs.mkdir(sessionsOf(home), { recursive: true });
  await fs.mkdir(sessionsOf(workspaceHome), { recursive: true });
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  setAgentSide(null);
  await fs.rm(path.dirname(home), { recursive: true, force: true });
});

describe('Claude watchSessionsDir on the agent side', () => {
  it('arms one content-free dir watch per sessions dir, and a change re-detects', async () => {
    const armed = fakeSide();
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    expect(armed.map((a) => a.request)).toEqual([
      { path: sessionsOf(home), kind: 'dir' },
      { path: sessionsOf(workspaceHome), kind: 'dir' },
    ]);
    armed[1].handlers.onChange();
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'not-running' })));
    watcher.stop();
    expect(armed.every((a) => a.closed)).toBe(true);
  });

  /** Real time past the 200 ms debounce and its detect: an absence check waits this long. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

  const stoppedInfo = { status: 'not-running' as const, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };

  it('the first sync reports nothing when the detect after arming equals the caller\'s baseline (r3 1)', async () => {
    vi.useRealTimers();
    const armed = fakeSide();
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true, baseline: stoppedInfo });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('a claude that still starts (no PID file yet), with the options a starting connect gives: no end (#214 r2 (1))', async () => {
    vi.useRealTimers();
    proc.children = [4243];
    proc.args = 'claude';
    proc.state = 'running';
    const armed = fakeSide();
    const onChange = vi.fn();
    // The timeline's connect: its own detect as the baseline, and the agent the client was told starts.
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true, baseline: stoppedInfo, callerShowsRunning: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('the first sync reports nothing when no baseline is given and nothing changed while it armed', async () => {
    vi.useRealTimers();
    const armed = fakeSide();
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('a change between the baseline and arming is reported once by the first sync (r2 B, r3 1)', async () => {
    vi.useRealTimers();
    const armed = fakeSide();
    const onChange = vi.fn();
    const before = { ...stoppedInfo, status: 'running' as const, sessionId: 'gone', jsonlPath: '/x/gone.jsonl', pid: 77 };
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true, baseline: before });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'not-running' }));
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('without skipInitial, the initial detect is the baseline: one report, not two', async () => {
    vi.useRealTimers();
    const armed = fakeSide();
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange);
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('a first sync whose watches are all refused does not re-detect', async () => {
    const armed = fakeSide(() => true);
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('a refused watch is re-armed at the next sync, which then re-detects', async () => {
    let refuseWorkspace = true;
    const armed = fakeSide((r) => refuseWorkspace && r.path === sessionsOf(workspaceHome));
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange, { skipInitial: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    refuseWorkspace = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(armed).toHaveLength(3));
    expect(armed.map((a) => a.request.path)).toEqual([sessionsOf(home), sessionsOf(workspaceHome), sessionsOf(workspaceHome)]);
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    watcher.stop();
  });

  it('a lost watch is re-armed at the next sync; an armed one is not re-armed', async () => {
    const armed = fakeSide();
    const watcher = watchSessionsDir(4242, () => {}, { skipInitial: true });
    await vi.waitFor(() => expect(armed).toHaveLength(2));
    armed[0].handlers.onLost?.();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(armed).toHaveLength(3));
    expect(armed.map((a) => a.request.path)).toEqual([sessionsOf(home), sessionsOf(workspaceHome), sessionsOf(home)]);
    watcher.stop();
  });

  /** `n` pid polls, each with real time for the detection it starts. */
  const polls = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      await realDelay(50);
    }
  };

  it('reports an end only for a process known to be gone, and once its pane is known (S5b2-2d 4b)', async () => {
    fakeSide(() => true); // no folder watch answers: only the pid poll can report
    await fs.writeFile(path.join(sessionsOf(home), '77.json'), JSON.stringify({ pid: 77, sessionId: 's', cwd: '/srv/project', startedAt: 5 }));
    proc.children = [77];
    proc.args = 'claude';
    proc.state = 'running';
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'running', pid: 77 })));
    onChange.mockClear();
    // Its state cannot be read: no end.
    proc.state = 'unknown';
    proc.children = [];
    await polls(2);
    expect(onChange).not.toHaveBeenCalled();
    // Gone, but the pane's processes cannot be listed: the pid stays, and the next poll asks again.
    proc.state = 'gone';
    proc.children = null;
    await polls(2);
    expect(onChange).not.toHaveBeenCalled();
    proc.children = [];
    await polls(1);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'not-running' }));
    await polls(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('an end whose detection is slow is reported once, although a later poll ran meanwhile', async () => {
    fakeSide(() => true);
    await fs.writeFile(path.join(sessionsOf(home), '77.json'), JSON.stringify({ pid: 77, sessionId: 's', cwd: '/srv/project', startedAt: 5 }));
    proc.children = [77];
    proc.args = 'claude';
    const onChange = vi.fn();
    const watcher = watchSessionsDir(4242, onChange);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'running', pid: 77 })));
    onChange.mockClear();
    let release!: () => void;
    proc.held = new Promise<void>((resolve) => { release = resolve; });
    proc.children = [];
    await polls(2);
    expect(onChange).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    await realDelay(50);
    expect(onChange).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('the run state of a pane whose children cannot be listed is unknown, never not running', async () => {
    proc.children = null;
    expect(await claudeRunState(4242)).toBe('unknown');
    proc.children = [];
    expect(await claudeRunState(4242)).toBe('not-running');
  });
});
