import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S5b2-2d part 7c-2 (consult ruling (a)): the real paths of the fixed transcript roots, as the agent side resolves
// them, for path-validation's synchronous checks. An entry is real, absent or unknown; a failed or late refresh keeps
// it; a value that is not an absolute, resolved path below `/` is unknown.

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const reals = await import('@/lib/transcript-root-reals');
const { fillRootReals, knownRootRealPath, noteRootReal, refreshRootReal, refreshRootRealSoon, resetRootReals, rootReal, ROOT_REAL_TIMEOUT_MS, ROOT_REFRESH_INTERVAL_MS } = reals;

const ROOT = '/home/agent/.codex/sessions';
const REAL = '/data/codex/sessions';

/** The local side, whose realpath answers through `answer`. */
const realpathBy = (answer: (file: string) => Promise<string>) => {
  const realpath = vi.fn(answer);
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath }) });
  return realpath;
};
const failWith = (code: string) => async (): Promise<string> => { throw Object.assign(new Error(code), { code }); };

beforeEach(() => resetRootReals());
afterEach(() => {
  vi.useRealTimers();
  delete process.env.PMUX_AGENT_USER;
  setAgentSide(LOCAL_AGENT_SIDE);
  resetRootReals();
});

describe('the real paths of the transcript roots', () => {
  it('an entry not asked yet is unknown: only the words count', () => {
    expect(rootReal(ROOT)).toEqual({ state: 'unknown' });
    expect(knownRootRealPath(ROOT)).toBeNull();
  });

  it('an answer is stored as the root\'s real path', async () => {
    const realpath = realpathBy(async () => REAL);
    expect(await refreshRootReal(ROOT)).toEqual({ state: 'real', path: REAL });
    expect(realpath).toHaveBeenCalledWith(ROOT);
    expect(knownRootRealPath(ROOT)).toBe(REAL);
  });

  it.each(['ENOENT', 'ENOTDIR'])('a root the agent side does not find (%s) is absent', async (code) => {
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    realpathBy(failWith(code));
    expect(await refreshRootReal(ROOT)).toEqual({ state: 'absent' });
    expect(knownRootRealPath(ROOT)).toBeNull();
  });

  it.each(['EACCES', 'ECONNRESET', 'EAGENTSIDEDOWN'])('a refresh that fails (%s) keeps the last value (T4)', async (code) => {
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    realpathBy(failWith(code));
    expect(await refreshRootReal(ROOT)).toEqual({ state: 'real', path: REAL });
    expect(knownRootRealPath(ROOT)).toBe(REAL);
  });

  it('a refresh that throws before it asks keeps the last value and does not reject', async () => {
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    realpathBy(() => { throw new Error('sync'); });
    await expect(refreshRootReal(ROOT)).resolves.toEqual({ state: 'real', path: REAL });
  });

  it('a late answer is not used: the refresh ends at its time limit with the last value', async () => {
    vi.useFakeTimers();
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    let answer: (value: string) => void = () => {};
    realpathBy(() => new Promise<string>((resolve) => { answer = resolve; }));
    const run = refreshRootReal(ROOT);
    await vi.advanceTimersByTimeAsync(ROOT_REAL_TIMEOUT_MS);
    expect(await run).toEqual({ state: 'real', path: REAL });
    answer('/elsewhere/sessions');
    await vi.advanceTimersByTimeAsync(0);
    expect(knownRootRealPath(ROOT)).toBe(REAL);
  });

  it.each([
    ['a relative path', 'data/sessions'],
    ['a path with a dot part', '/data/../data/sessions'],
    ['a trailing slash', '/data/sessions/'],
    ['the filesystem root', '/'],
    ['an empty string', ''],
    ['not a string', 42],
    ['null', null],
  ])('a value that is %s is unknown, by an answer or by a note (T5)', async (_what, value) => {
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    realpathBy(async () => value as string);
    expect(await refreshRootReal(ROOT)).toEqual({ state: 'unknown' });
    noteRootReal(ROOT, REAL);
    noteRootReal(ROOT, value);
    expect(knownRootRealPath(ROOT)).toBeNull();
  });

  it('one refresh of a root at a time: a second caller shares the running one', async () => {
    let answer: (value: string) => void = () => {};
    const realpath = realpathBy(() => new Promise<string>((resolve) => { answer = resolve; }));
    const first = refreshRootReal(ROOT);
    const second = refreshRootReal(ROOT);
    await Promise.resolve();
    answer(REAL);
    expect(await first).toEqual({ state: 'real', path: REAL });
    expect(await second).toEqual({ state: 'real', path: REAL });
    expect(realpath).toHaveBeenCalledTimes(1);
  });

  it('a request\'s refresh asks at most once in each interval; a refresh the hook or the boot starts is not limited', async () => {
    vi.useFakeTimers();
    const realpath = realpathBy(async () => REAL);
    await refreshRootRealSoon(ROOT);
    await refreshRootRealSoon(ROOT);
    expect(realpath).toHaveBeenCalledTimes(1);
    await refreshRootReal(ROOT);
    expect(realpath).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(ROOT_REFRESH_INTERVAL_MS - 1);
    await refreshRootRealSoon(ROOT);
    expect(realpath).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await refreshRootRealSoon(ROOT);
    expect(realpath).toHaveBeenCalledTimes(3);
  });

  it('a boot fill whose answer came late asks once more in the background, and does not wait for it (#210 r1 (4))', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const realpath = realpathBy(() => {
      calls += 1;
      return calls === 1 ? new Promise<string>(() => {}) : new Promise<string>((resolve) => setTimeout(() => resolve(REAL), 300));
    });
    const fill = fillRootReals([ROOT]);
    await vi.advanceTimersByTimeAsync(ROOT_REAL_TIMEOUT_MS);
    await fill;
    expect(realpath).toHaveBeenCalledTimes(2);
    expect(knownRootRealPath(ROOT)).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    expect(knownRootRealPath(ROOT)).toBe(REAL);
    expect(realpath).toHaveBeenCalledTimes(2);
  });

  it('a boot fill that is answered in time, or that fails, asks no more', async () => {
    const realpath = realpathBy(async (file) => {
      if (file === ROOT) return REAL;
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    await fillRootReals([ROOT, '/home/agent/.grok/sessions']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(realpath).toHaveBeenCalledTimes(2);
    expect(knownRootRealPath(ROOT)).toBe(REAL);
  });

  it('two copies of the module share one holder, as the standalone bundle and the server do (T7)', async () => {
    noteRootReal(ROOT, REAL);
    vi.resetModules();
    const copy = await import('@/lib/transcript-root-reals');
    expect(copy).not.toBe(reals);
    expect(copy.knownRootRealPath(ROOT)).toBe(REAL);
    copy.noteRootReal(ROOT, '/other/sessions');
    expect(knownRootRealPath(ROOT)).toBe('/other/sessions');
  });

  it('a changed PMUX_AGENT_USER does not reuse the entry another agent user resolved (T8)', async () => {
    realpathBy(async () => REAL);
    await refreshRootReal(ROOT);
    process.env.PMUX_AGENT_USER = 'agent-b';
    expect(rootReal(ROOT)).toEqual({ state: 'unknown' });
    noteRootReal(ROOT, '/b/sessions');
    delete process.env.PMUX_AGENT_USER;
    expect(knownRootRealPath(ROOT)).toBe(REAL);
  });
});
