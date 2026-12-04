import { describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_EXIT_FILE_GRACE_MS,
  LivenessManager,
  REMOTE_JOB_UNREACHABLE_BOUND,
  isPidAliveReal,
  procStateOf,
  readProcState,
  parseProbeAge,
  tailLines,
  PROBE_FAILURE_ALERT_THRESHOLD,
  type ILivenessManagerDeps,
  type IProbeRunResult,
} from '@/lib/liveness-manager';
import type { IBackgroundJob, ILivenessProbe, TLivenessEvent } from '@/types/liveness';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';

const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, info: () => {}, error: () => {}, fatal: () => {},
    warn: (...args: unknown[]) => logs.warn(...args),
    child: () => logger,
  };
  return { createLogger: () => logger };
});

vi.mock('@/lib/liveness-store', () => ({
  readAllLiveness: vi.fn(async () => ({ probes: [], jobs: [] })),
  upsertProbe: vi.fn(async () => {}),
  removeProbes: vi.fn(async () => 0),
  upsertJob: vi.fn(async () => {}),
  removeJobs: vi.fn(async () => 0),
  removeTabEntries: vi.fn(async () => {}),
}));

const probe = (overrides: Partial<ILivenessProbe> = {}): ILivenessProbe => ({
  workspaceId: 'ws-1',
  tabId: 'tab-1',
  label: 'drain',
  command: 'progress-age.sh',
  stalenessThresholdS: 900,
  intervalS: 60,
  registeredAt: 0,
  ...overrides,
});

const job = (overrides: Partial<IBackgroundJob> = {}): IBackgroundJob => ({
  workspaceId: 'ws-1',
  tabId: 'tab-1',
  pid: 4242,
  label: 'drain',
  registeredAt: 0,
  ...overrides,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

interface IHarness {
  manager: LivenessManager;
  events: TLivenessEvent[];
  tick: () => Promise<void>;
  setNow: (t: number) => void;
  deps: ILivenessManagerDeps & {
    runCommand: ReturnType<typeof vi.fn>;
    isPidAlive: ReturnType<typeof vi.fn>;
    readTail: ReturnType<typeof vi.fn>;
  };
}

const harness = (): IHarness => {
  let now = 1_000_000;
  const deps = {
    runCommand: vi.fn<(c: string, cwd: string | undefined, t: number) => Promise<IProbeRunResult>>(
      async () => ({ stdout: '0\n', stderr: '', exitCode: 0 }),
    ),
    isPidAlive: vi.fn<(pid: number) => Promise<boolean>>(async () => true),
    readTail: vi.fn<(file: string, maxBytes: number) => Promise<string | null>>(async () => null),
    resolveCwd: async () => '/tmp',
    now: () => now,
  };
  const manager = new LivenessManager(deps);
  const events: TLivenessEvent[] = [];
  return {
    manager,
    events,
    deps,
    tick: () => manager.tick((e) => events.push(e)),
    setNow: (t: number) => { now = t; },
  };
};

describe('parseProbeAge', () => {
  it('reads a fully numeric last non-empty line', () => {
    expect(parseProbeAge('noise\n1234\n')).toBe(1234);
    expect(parseProbeAge('noise\n42.5')).toBe(42.5);
    expect(parseProbeAge('noise\n1.5e2')).toBe(150);
    expect(parseProbeAge('0')).toBe(0);
  });

  it.each([
    '',
    '\n\n',
    'still warming up',
    'last_done_s_ago: 42.5',
    '-1',
    'NaN',
    'Infinity',
    '1e309',
  ])('rejects invalid age output %j', (output) => {
    expect(parseProbeAge(output)).toBeNull();
  });
});

describe('tailLines', () => {
  it('keeps the last N non-blank lines', () => {
    expect(tailLines('a\nb\n\nc\nd\n', 2)).toBe('c\nd');
  });
});

describe('probe stall episodes', () => {
  it('fresh probe emits nothing', async () => {
    const h = harness();
    await h.manager.registerProbe(probe());
    h.deps.runCommand.mockResolvedValue({ stdout: '30\n', stderr: '', exitCode: 0 });
    await h.tick();
    expect(h.events).toEqual([]);
    const { probes } = await h.manager.statusForTab('tab-1');
    expect(probes[0]).toMatchObject({ lastAgeS: 30, stale: false, consecutiveFailures: 0 });
  });

  it('stall fires once, re-fires after another threshold of silence, resets on fresh', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ stalenessThresholdS: 900, intervalS: 60 }));

    h.deps.runCommand.mockResolvedValue({ stdout: '1000\n', stderr: '', exitCode: 0 });
    await h.tick();
    expect(h.events.map((e) => e.kind)).toEqual(['stalled']);

    // Same episode, age not yet a full threshold beyond the last alert: silent.
    h.setNow(1_000_000 + 61_000);
    h.deps.runCommand.mockResolvedValue({ stdout: '1500\n', stderr: '', exitCode: 0 });
    await h.tick();
    expect(h.events).toHaveLength(1);

    // A further threshold of silence re-alerts — an ignored stall stays loud.
    h.setNow(1_000_000 + 122_000);
    h.deps.runCommand.mockResolvedValue({ stdout: '1901\n', stderr: '', exitCode: 0 });
    await h.tick();
    expect(h.events).toHaveLength(2);

    // Fresh again closes the episode; the next stall is a new first alert.
    h.setNow(1_000_000 + 183_000);
    h.deps.runCommand.mockResolvedValue({ stdout: '10\n', stderr: '', exitCode: 0 });
    await h.tick();
    h.setNow(1_000_000 + 244_000);
    h.deps.runCommand.mockResolvedValue({ stdout: '950\n', stderr: '', exitCode: 0 });
    await h.tick();
    expect(h.events).toHaveLength(3);
    expect(h.events.every((e) => e.kind === 'stalled')).toBe(true);
  });

  it('respects the probe interval', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ intervalS: 300 }));
    await h.tick();
    expect(h.deps.runCommand).toHaveBeenCalledTimes(1);
    h.setNow(1_000_000 + 60_000);
    await h.tick();
    expect(h.deps.runCommand).toHaveBeenCalledTimes(1);
    h.setNow(1_000_000 + 301_000);
    await h.tick();
    expect(h.deps.runCommand).toHaveBeenCalledTimes(2);
  });
});

describe('probe failures', () => {
  it('alerts once after the failure threshold and resets on success', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ intervalS: 60 }));
    h.deps.runCommand.mockResolvedValue({ stdout: '', stderr: 'boom', exitCode: 1 });

    for (let i = 0; i < PROBE_FAILURE_ALERT_THRESHOLD + 1; i++) {
      h.setNow(1_000_000 + i * 61_000);
      await h.tick();
    }
    expect(h.events.map((e) => e.kind)).toEqual(['probe-failed']);
    const failed = h.events[0] as Extract<TLivenessEvent, { kind: 'probe-failed' }>;
    expect(failed.failures).toBe(PROBE_FAILURE_ALERT_THRESHOLD);
    expect(failed.error).toContain('boom');

    // Recovery clears the failure episode.
    h.setNow(2_000_000);
    h.deps.runCommand.mockResolvedValue({ stdout: '5\n', stderr: '', exitCode: 0 });
    await h.tick();
    const { probes } = await h.manager.statusForTab('tab-1');
    expect(probes[0]).toMatchObject({ consecutiveFailures: 0, lastError: null, lastAgeS: 5 });
  });

  it('treats exit-0 non-numeric output as a failure, not as fresh', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ intervalS: 60 }));
    h.deps.runCommand.mockResolvedValue({ stdout: 'no rows\n', stderr: '', exitCode: 0 });
    for (let i = 0; i < PROBE_FAILURE_ALERT_THRESHOLD; i++) {
      h.setNow(1_000_000 + i * 61_000);
      await h.tick();
    }
    expect(h.events.map((e) => e.kind)).toEqual(['probe-failed']);
  });
});

describe('background jobs', () => {
  it('emits bg-failed once with a strict nonzero exit code and stderr tail, then forgets the pid', async () => {
    const h = harness();
    await h.manager.registerJob(job({ stderrFile: '/tmp/j.err', exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockImplementation(async (file: string) =>
      file === '/tmp/j.exit' ? '137\n' : 'line1\nline2\nfatal: attest failed\n');

    await h.tick();
    expect(h.events).toHaveLength(1);
    const died = h.events[0] as Extract<TLivenessEvent, { kind: 'bg-failed' }>;
    expect(died.kind).toBe('bg-failed');
    expect(died.exitCode).toBe(137);
    expect(died.stderrTail).toContain('fatal: attest failed');

    // One-shot: the corpse is not renotified on the next tick.
    await h.tick();
    expect(h.events).toHaveLength(1);
    const { backgroundJobs } = await h.manager.statusForTab('tab-1');
    expect(backgroundJobs).toEqual([]);
  });

  it('a local read that could not run waits a tick with the grace untouched; the side back, bg-failed has its code (7c-4 T4)', async () => {
    const h = harness();
    await h.manager.registerJob(job({ stderrFile: '/tmp/j.err', exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    const down = Object.assign(new Error('no agent side'), { code: 'ENOAGENTSIDE' });
    h.deps.readTail.mockRejectedValue(down);
    await h.tick();
    // Long past the grace, still down: the files are unknown, never absent, so no event and the job stays.
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS * 10);
    await h.tick();
    expect(h.events).toEqual([]);
    expect((await h.manager.statusForTab('tab-1')).backgroundJobs).toHaveLength(1);
    // The exit code reads, the stderr read could not run: the job waits one more tick. It is the third skipped tick in a
    // row, so the job's state is reported unknown once (#217 r1 (2)).
    h.deps.readTail.mockImplementation(async (file: string) => { if (file === '/tmp/j.exit') return '3\n'; throw down; });
    await h.tick();
    expect(h.events).toEqual([expect.objectContaining({ kind: 'bg-host-unreachable', failures: REMOTE_JOB_UNREACHABLE_BOUND })]);
    h.deps.readTail.mockImplementation(async (file: string) => (file === '/tmp/j.exit' ? '3\n' : 'boom\n'));
    await h.tick();
    expect(h.events.slice(1)).toEqual([expect.objectContaining({ kind: 'bg-failed', exitCode: 3, stderrTail: 'boom' })]);
  });

  it('#217 r1 (2): a local job whose reads never run is reported once after 3 skipped ticks, with one warn per run of skips', async () => {
    logs.warn.mockClear();
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockRejectedValue(Object.assign(new Error('no runner is connected'), { code: 'ERUNNERDOWN' }));
    for (let i = 1; i < REMOTE_JOB_UNREACHABLE_BOUND; i += 1) await h.tick();
    expect(h.events).toEqual([]);
    await h.tick();
    expect(h.events).toEqual([{
      kind: 'bg-host-unreachable', job: expect.objectContaining({ pid: 4242 }), host: 'this host\'s agent side',
      failures: REMOTE_JOB_UNREACHABLE_BOUND, error: 'ERUNNERDOWN: no runner is connected',
    }]);
    // Never again for this job, however long the reads stay down; and one warn line for the whole run of skips.
    for (let i = 0; i < 5; i += 1) await h.tick();
    expect(h.events).toHaveLength(1);
    const skipWarns = () => logs.warn.mock.calls.filter(([, text]) => typeof text === 'string' && text.includes('could not be read'));
    expect(skipWarns()).toHaveLength(1);
    // A read that answers ends the run: the job is judged as before, and its event comes.
    h.deps.readTail.mockResolvedValue('0\n');
    await h.tick();
    expect(h.events.slice(1)).toEqual([expect.objectContaining({ kind: 'bg-completed', exitCode: 0 })]);
  });

  it('#217 r1 (2): a run of skips that a read ends starts its count again; a live job ends a run too', async () => {
    logs.warn.mockClear();
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    const down = Object.assign(new Error('late'), { code: 'ETIMEDOUT' });
    h.deps.readTail.mockRejectedValue(down);
    h.deps.isPidAlive.mockResolvedValue(false);
    await h.tick();
    await h.tick();
    // A tick whose read answers (no exit code yet, inside the grace) ends the run of skips.
    h.deps.readTail.mockResolvedValueOnce(null);
    await h.tick();
    await h.tick();
    await h.tick();
    expect(h.events).toEqual([]);
    // The job is seen alive: the run of skips ends there too.
    h.deps.isPidAlive.mockResolvedValue(true);
    await h.tick();
    h.deps.isPidAlive.mockResolvedValue(false);
    await h.tick();
    await h.tick();
    expect(h.events).toEqual([]);
    await h.tick();
    expect(h.events).toEqual([expect.objectContaining({ kind: 'bg-host-unreachable', failures: REMOTE_JOB_UNREACHABLE_BOUND })]);
    const skipWarns = logs.warn.mock.calls.filter(([, text]) => typeof text === 'string' && text.includes('could not be read'));
    expect(skipWarns).toHaveLength(3);
  });

  it('the exit-file grace starts at the first read that answers, not at a tick whose read could not run (7c-4 T4)', async () => {
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockRejectedValueOnce(Object.assign(new Error('runner lost'), { code: 'ERUNNERLOST' }));
    await h.tick();
    // The file is absent from here on: the grace starts now, so the job is not given up at once.
    h.deps.readTail.mockResolvedValue(null);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS * 10);
    await h.tick();
    expect(h.events).toEqual([]);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS * 11);
    await h.tick();
    expect(h.events).toEqual([expect.objectContaining({ kind: 'bg-exited-unknown' })]);
  });

  it('reports alive jobs in statusForTab and stays silent', async () => {
    const h = harness();
    await h.manager.registerJob(job());
    await h.tick();
    expect(h.events).toEqual([]);
    const { backgroundJobs } = await h.manager.statusForTab('tab-1');
    expect(backgroundJobs[0]).toMatchObject({ pid: 4242, alive: true });
  });

  it('emits bg-completed for exit zero without removing the tab probes', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ label: 'ongoing' }));
    await h.manager.registerProbe(probe({ label: 'other' }));
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValue('0\n');

    await h.tick();

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: 'bg-completed', exitCode: 0 });
    const { probes, backgroundJobs } = await h.manager.statusForTab('tab-1');
    expect(probes.map((p) => p.label).sort()).toEqual(['ongoing', 'other']);
    expect(backgroundJobs).toEqual([]);
  });

  it.each(['137 trailing', 'exit 137', '1.5', '1e2'])('rejects malformed exit code %j', async (exitOutput) => {
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValue(exitOutput);

    await h.tick();
    expect(h.events).toEqual([]);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS);
    await h.tick();

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: 'bg-exited-unknown' });
  });

  it('rejects an oversized exit file whose truncated tail looks like exit zero', async () => {
    const h = harness();
    const exitOutput = `x${' '.repeat(63)}0`;
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockImplementation(async (_file: string, maxBytes: number) => exitOutput.slice(-maxBytes));

    await h.tick();
    expect(h.events).toEqual([]);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS);
    await h.tick();

    expect(h.deps.readTail).toHaveBeenCalledWith('/tmp/j.exit', 65);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: 'bg-exited-unknown' });
  });

  it('allows a bounded grace period for a delayed exit file', async () => {
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValueOnce(null).mockResolvedValueOnce('0\n');

    await h.tick();
    expect(h.events).toEqual([]);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS - 1);
    await h.tick();

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: 'bg-completed', exitCode: 0 });
  });

  it('emits bg-exited-unknown once when exit/stderr files remain missing after grace', async () => {
    const h = harness();
    await h.manager.registerJob(job({ stderrFile: '/tmp/gone.err', exitCodeFile: '/tmp/gone.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValue(null);
    await h.tick();
    expect(h.events).toEqual([]);
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS);
    await h.tick();
    const died = h.events[0] as Extract<TLivenessEvent, { kind: 'bg-exited-unknown' }>;
    expect(died.stderrTail).toBeNull();
    await h.tick();
    expect(h.events).toHaveLength(1);
  });

  it('emits once when overlapping ticks inspect the same dead registration', async () => {
    const h = harness();
    const exitRead = deferred<string | null>();
    const bothReading = deferred<void>();
    let reads = 0;
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) bothReading.resolve();
      return exitRead.promise;
    });

    const first = h.tick();
    const second = h.tick();
    await bothReading.promise;
    exitRead.resolve('0\n');
    await Promise.all([first, second]);

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ kind: 'bg-completed' });
    expect((await h.manager.statusForTab('tab-1')).backgroundJobs).toEqual([]);
  });

  it('does not delete or report a same-pid registration replaced during an in-flight tick', async () => {
    const h = harness();
    const exitRead = deferred<string | null>();
    const reading = deferred<void>();
    const replacement = job({ label: 'replacement', registeredAt: 1_000_001, exitCodeFile: '/tmp/new.exit' });
    await h.manager.registerJob(job({ label: 'original', exitCodeFile: '/tmp/old.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockImplementation(async () => {
      reading.resolve();
      return exitRead.promise;
    });

    const staleTick = h.tick();
    await reading.promise;
    await h.manager.registerJob(replacement);
    exitRead.resolve('0\n');
    await staleTick;

    expect(h.events).toEqual([]);
    expect((await h.manager.statusForTab('tab-1')).backgroundJobs).toEqual([
      expect.objectContaining({ pid: 4242, label: 'replacement', registeredAt: 1_000_001 }),
    ]);
  });
});

describe('unregistration', () => {
  it('removeTab drops all of a tab\'s registrations', async () => {
    const h = harness();
    await h.manager.registerProbe(probe());
    await h.manager.registerJob(job());
    h.manager.removeTab('ws-1', 'tab-1');
    await new Promise((r) => setTimeout(r, 0));
    const { probes, backgroundJobs } = await h.manager.statusForTab('tab-1');
    expect(probes).toEqual([]);
    expect(backgroundJobs).toEqual([]);
  });

  it('unregisterProbes by label removes only that probe', async () => {
    const h = harness();
    await h.manager.registerProbe(probe({ label: 'a' }));
    await h.manager.registerProbe(probe({ label: 'b' }));
    await h.manager.unregisterProbes('ws-1', 'tab-1', 'a');
    const { probes } = await h.manager.statusForTab('tab-1');
    expect(probes.map((p) => p.label)).toEqual(['b']);
  });
});

// Behaviour 6 (orchestrator, 27 Sep ~11:41Z, tab-peo88o): a registered job whose process
// died must report exactly once, even when nobody saw it die, and before its tab is judged.
describe('a job that died unseen reports once (behaviour 6)', () => {
  it('reports a job hydrated from the store whose pid was gone before the first tick, then never again', async () => {
    const store = await import('@/lib/liveness-store');
    vi.mocked(store.readAllLiveness).mockResolvedValueOnce({ probes: [], jobs: [job({ pid: 777, exitCodeFile: '/tmp/gate.exit' })] });
    const h = harness();
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValue('0\n');

    await h.tick();
    await h.tick();

    expect(h.events).toEqual([expect.objectContaining({ kind: 'bg-completed', exitCode: 0, job: expect.objectContaining({ pid: 777 }) })]);
    expect(store.removeJobs).toHaveBeenCalledWith('ws-1', 'tab-1', 777);
  });

  it('reports a job whose pid is gone before any watcher looks, with an unknown status when it left no exit file', async () => {
    const h = harness();
    h.deps.isPidAlive.mockResolvedValue(false);
    await h.manager.registerJob(job());
    await h.tick();
    await h.tick();
    expect(h.events).toEqual([expect.objectContaining({ kind: 'bg-exited-unknown' })]);
  });

  it('reconcileJobs reports one tab\'s dead job now, and a tick running beside it adds nothing', async () => {
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    await h.manager.registerJob(job({ tabId: 'tab-2', pid: 5151 }));
    h.deps.isPidAlive.mockImplementation(async (pid: number) => pid === 5151);
    h.deps.readTail.mockResolvedValue('0\n');
    const seen: TLivenessEvent[] = [];

    const [result] = await Promise.all([h.manager.reconcileJobs('tab-1', (e) => seen.push(e)), h.tick()]);

    expect([...seen, ...h.events]).toEqual([expect.objectContaining({ kind: 'bg-completed', job: expect.objectContaining({ tabId: 'tab-1' }) })]);
    expect(result.pendingDead).toBe(0);
    expect(result.reported + h.events.length).toBe(1);
    // The other tab's live job is untouched.
    expect((await h.manager.statusForTab('tab-2')).backgroundJobs).toEqual([expect.objectContaining({ pid: 5151, alive: true })]);
  });

  it('reconcileJobs names a dead job whose exit file is still inside its grace as pending, not reported', async () => {
    const h = harness();
    await h.manager.registerJob(job({ exitCodeFile: '/tmp/j.exit' }));
    h.deps.isPidAlive.mockResolvedValue(false);
    h.deps.readTail.mockResolvedValue(null);
    const seen: TLivenessEvent[] = [];
    expect(await h.manager.reconcileJobs('tab-1', (e) => seen.push(e))).toEqual({ reported: 0, pendingDead: 1 });
    h.setNow(1_000_000 + BACKGROUND_EXIT_FILE_GRACE_MS);
    expect(await h.manager.reconcileJobs('tab-1', (e) => seen.push(e))).toEqual({ reported: 1, pendingDead: 0 });
    expect(seen).toEqual([expect.objectContaining({ kind: 'bg-exited-unknown' })]);
  });
});

describe('isPidAliveReal: a zombie is an exit (behaviour 6)', () => {
  it('reads the procfs state: Z and X are exits, a running or sleeping pid is alive, a gone pid is dead', async () => {
    expect(await isPidAliveReal(process.pid, async () => 'S')).toBe(true);
    expect(await isPidAliveReal(process.pid, async () => 'R')).toBe(true);
    expect(await isPidAliveReal(process.pid, async () => 'Z')).toBe(false);
    expect(await isPidAliveReal(process.pid, async () => 'X')).toBe(false);
    // No procfs: the kill verdict stands.
    expect(await isPidAliveReal(process.pid, async () => null)).toBe(true);
    expect(await isPidAliveReal(2 ** 22 + 12345, async () => 'S')).toBe(false);
  });

  it('parses the state after a command name that holds spaces and parentheses', async () => {
    expect(procStateOf('4242 (gate (r1) wait) Z 1 4242 4242 0 -1')).toBe('Z');
    expect(procStateOf('4242 (sleep) S 1 4242')).toBe('S');
    expect(procStateOf('garbage')).toBeNull();
    expect(procStateOf('4242 (x)')).toBeNull();
    expect(await readProcState(process.pid)).toMatch(/^[RSDTtWXZIKP]$/);
    expect(await readProcState(2 ** 22 + 12345)).toBeNull();
  });

  it('S5b2-2b: a state the agent side cannot read leaves the kill verdict standing (unreadable, never gone)', async () => {
    setAgentSide({ ...LOCAL_AGENT_SIDE, proc: async () => { throw Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }); } });
    expect(await readProcState(process.pid)).toBeNull();
    expect(await isPidAliveReal(process.pid)).toBe(true);
    expect(await isPidAliveReal(2 ** 22 + 12345)).toBe(false);
  });

  it('S5b2-2b: the state comes from the agent side, for the pid asked', async () => {
    const asked: unknown[] = [];
    setAgentSide({ ...LOCAL_AGENT_SIDE, proc: async (request) => { asked.push(request); return { pid: request.pid, gone: false, state: 'Z' }; } });
    expect(await readProcState(4242)).toBe('Z');
    expect(asked).toEqual([{ pid: 4242, fields: ['state'] }]);
  });

  it.runIf(process.platform === 'linux')('sees a real unreaped child as dead although kill(pid, 0) still succeeds', async () => {
    // `sleep 30` becomes the parent of the short sleep and never reaps it: a zombie.
    const { spawn } = await import('child_process');
    const parent = spawn('/bin/sh', ['-c', 'sleep 0.2 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = await new Promise<number>((resolve) => parent.stdout!.once('data', (d: Buffer) => resolve(Number(String(d).trim()))));
      await vi.waitFor(async () => expect(await readProcState(pid)).toBe('Z'), { timeout: 5000, interval: 50 });
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(await isPidAliveReal(pid)).toBe(false);
    } finally {
      parent.kill('SIGKILL');
    }
  });
});

describe('takeJobs (ADR-0028: a restart retires the jobs and gives them back on failure)', () => {
  it('unregisters the tab\'s jobs and returns them; another tab\'s job stays', async () => {
    const h = harness();
    await h.manager.registerJob(job({ pid: 1 }));
    await h.manager.registerJob(job({ pid: 2, label: 'gate' }));
    await h.manager.registerJob(job({ pid: 3, tabId: 'tab-2' }));
    const taken = await h.manager.takeJobs('ws-1', 'tab-1');
    expect(taken.map((j) => j.pid).sort()).toEqual([1, 2]);
    expect((await h.manager.statusForTab('tab-1')).backgroundJobs).toEqual([]);
    expect((await h.manager.statusForTab('tab-2')).backgroundJobs.map((j) => j.pid)).toEqual([3]);
    for (const taken1 of taken) await h.manager.registerJob(taken1);
    expect((await h.manager.statusForTab('tab-1')).backgroundJobs.map((j) => j.pid).sort()).toEqual([1, 2]);
  });
});
