import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S5b2-2d part 7b (S10 review r1 F7): a Codex hook's transcript becomes the tab's only when its real path, read by the
// agent side, is under ~/.codex/sessions. A path the agent side cannot read stays the tab's: every later read is judged
// again and shows read-failed. Dropped, it would show a session with no transcript.

const status = vi.hoisted(() => ({
  applyAgentHookMeta: vi.fn(() => ({ tabId: 'tab-a', cliState: 'busy' })),
  handleProviderEvent: vi.fn(),
  handleToolCall: vi.fn(),
  codexLaunchLifecycle: vi.fn(() => null),
  recordSkippedReplay: vi.fn(),
  agentSessionIdForTmuxSession: vi.fn((): string | null => null),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => status }));
vi.mock('@/lib/providers/codex/launch-lifecycle', () => {
  // The gates' contract: a live hook's work runs in the tab's lock, one at a time in the order the hooks reached it;
  // a replay takes no lock, and its work is synchronous.
  let lock: Promise<unknown> = Promise.resolve();
  const locked = async (_session: string, _hook: unknown, work: () => unknown) => {
    const turn = lock.then(work);
    lock = turn.catch(() => {});
    return { ok: true, value: await turn };
  };
  const replayed = async (_session: string, _generation: unknown, work: () => unknown) => {
    const value = work();
    if (value instanceof Promise) throw new Error('a replay must be applied in one turn');
    return { ok: true, value };
  };
  return {
    CODEX_HOOK_DEADLINE_MS: 1_500,
    CODEX_PROCESS_UNREAD: 'process-identity-unavailable',
    withReplayedCodexHookGeneration: replayed,
    withValidatedCodexHookGeneration: locked,
    withValidatedLegacyCodexHook: locked,
  };
});

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const { codexTranscriptPlace, TRANSCRIPT_PLACE_TIMEOUT_MS } = await import('@/lib/providers/codex/hook-transcript');
const { ROLLOUT_READ_TIMEOUT_MS } = await import('@/lib/providers/codex/subagent-hook');
const { HOOK_MAX_TIME_SECONDS } = await import('@/lib/hook-scripts');
const { dispatchHook } = await import('@/lib/hook-dispatch');

const SID = '01a008c1-bb96-71d1-9769-b63ff478fd9f';
const ROOT = path.join(os.homedir(), '.codex', 'sessions');
let dir = '';
let outside = '';

const write = (file: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
};

/** The local side, whose realpath rejects with `code`. */
const failRealpath = (code: string) => setAgentSide({
  ...LOCAL_AGENT_SIDE,
  files: Object.assign(Object.create(LOCAL_AGENT_FILES), {
    realpath: async () => { throw Object.assign(new Error(code), { code }); },
  }),
});

const boundPath = async (transcript: string, replayedAt?: number) => {
  await dispatchHook({
    query: { provider: 'codex', tmuxSession: 'pt-ws-a-pane-b-tab-a', generation: 'g1' },
    body: { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: transcript, prompt: 'go' },
    replayedAt,
  });
  expect(status.applyAgentHookMeta).toHaveBeenCalledTimes(1);
  const [, , meta] = status.applyAgentHookMeta.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
  expect(meta).toMatchObject({ sessionId: SID, lastUserMessage: 'go' });
  return meta.jsonlPath;
};

beforeEach(() => {
  vi.clearAllMocks();
  fs.mkdirSync(ROOT, { recursive: true });
  dir = fs.mkdtempSync(path.join(ROOT, 'hook-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-codex-outside-'));
});
afterEach(() => {
  setAgentSide(null);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('codexTranscriptPlace', () => {
  it('a file, and a file not written yet in a folder not made yet, are inside', async () => {
    expect(await codexTranscriptPlace(write(path.join(dir, 'a.jsonl')))).toBe('inside');
    expect(await codexTranscriptPlace(path.join(dir, '12', '04', 'new.jsonl'))).toBe('inside');
    expect(await codexTranscriptPlace(path.join(ROOT, 'no-such-year', 'new.jsonl'))).toBe('inside');
  });

  it('a link out, a file not written yet below a linked folder, and a path elsewhere are outside', async () => {
    fs.symlinkSync(write(path.join(outside, 'b.jsonl')), path.join(dir, 'link.jsonl'));
    fs.symlinkSync(outside, path.join(dir, 'linked'));
    for (const file of [path.join(dir, 'link.jsonl'), path.join(dir, 'linked', 'new.jsonl'), path.join(outside, 'b.jsonl')]) {
      expect(await codexTranscriptPlace(file), file).toBe('outside');
    }
  });

  it.each([['ENOENT', 'outside'], ['ENOTDIR', 'outside'], ['ELOOP', 'outside'], ['ENAMETOOLONG', 'outside'], ['ERUNNERDOWN', 'unread'], ['ETIMEDOUT', 'unread'], ['EACCES', 'unread']])(
    'a root whose real path fails with %s is %s', async (code, place) => {
      failRealpath(code);
      expect(await codexTranscriptPlace(path.join(dir, 'a.jsonl'))).toBe(place);
    },
  );

  it('a NUL byte or a name too long to exist is outside, and the hook does not bind it', async () => {
    const long = path.join(dir, `${'n'.repeat(300)}.jsonl`);
    for (const file of [path.join(dir, 'a\0.jsonl'), long]) expect(await codexTranscriptPlace(file)).toBe('outside');
    // The tab is bound to the hook's session: for another one, the rollout's first line is read before this (#197).
    status.agentSessionIdForTmuxSession.mockReturnValue(SID);
    try {
      expect(await boundPath(path.join(dir, 'a\0.jsonl'))).toBeUndefined();
      status.applyAgentHookMeta.mockClear();
      expect(await boundPath(long)).toBeUndefined();
    } finally {
      status.agentSessionIdForTmuxSession.mockReturnValue(null);
    }
  });

  it('a real path that does not come in time is unread, and the hook stays bound', async () => {
    // With the rollout read before it, the hook script still sees the answer: its POST is cut at HOOK_MAX_TIME_SECONDS.
    expect(ROLLOUT_READ_TIMEOUT_MS + TRANSCRIPT_PLACE_TIMEOUT_MS).toBeLessThanOrEqual(HOOK_MAX_TIME_SECONDS * 1_000 - 500);
    const file = write(path.join(dir, 'a.jsonl'));
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath: () => new Promise(() => {}) }) });
    vi.useFakeTimers();
    try {
      let place: string | undefined;
      void codexTranscriptPlace(file).then((answer) => { place = answer; });
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_PLACE_TIMEOUT_MS - 1);
      expect(place).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(place).toBe('unread');
    } finally {
      vi.useRealTimers();
    }
    expect(await boundPath(file)).toBe(file);
  });

  it('a live hook\'s check takes what is left of its request\'s deadline, not its own fixed bound', async () => {
    const file = write(path.join(dir, 'a.jsonl'));
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath: () => new Promise(() => {}) }) });
    vi.useFakeTimers();
    try {
      // 120 ms left: unread at 120 ms, long before the replay's bound.
      let place: string | undefined;
      void codexTranscriptPlace(file, performance.now() + 120).then((answer) => { place = answer; });
      await vi.advanceTimersByTimeAsync(119);
      expect(place).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(place).toBe('unread');
      // More left than the replay's bound: the check may use all of it.
      let later: string | undefined;
      void codexTranscriptPlace(file, performance.now() + TRANSCRIPT_PLACE_TIMEOUT_MS + 300).then((answer) => { later = answer; });
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_PLACE_TIMEOUT_MS + 299);
      expect(later).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(later).toBe('unread');
      // A deadline already past: unread at once, never a wait.
      let past: string | undefined;
      void codexTranscriptPlace(file, performance.now() - 50).then((answer) => { past = answer; });
      await vi.advanceTimersByTimeAsync(0);
      expect(past).toBe('unread');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks the agent side, never the server\'s own fs', async () => {
    const asked: string[] = [];
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath: async (file: string) => { asked.push(file); return file; } }),
    });
    const file = path.join(dir, 'only-the-agent-sees-it.jsonl');
    expect(await codexTranscriptPlace(file)).toBe('inside');
    expect(asked).toEqual([ROOT, file]);
  });
});

describe('a codex hook binds its transcript', () => {
  it.each([undefined, 1_790_648_000_000])('inside the sessions folder: bound (replayedAt=%s)', async (replayedAt) => {
    const file = write(path.join(dir, `rollout-${SID}.jsonl`));
    expect(await boundPath(file, replayedAt)).toBe(file);
  });

  it.each([undefined, 1_790_648_000_000])('through a link out of it: ignored, and the rest of the hook applies (replayedAt=%s)', async (replayedAt) => {
    write(path.join(outside, `rollout-${SID}.jsonl`));
    fs.symlinkSync(outside, path.join(dir, 'linked'));
    expect(await boundPath(path.join(dir, 'linked', `rollout-${SID}.jsonl`), replayedAt)).toBeUndefined();
  });

  it.each(['g1', ''])('hooks are applied in the order they arrived, also when the first check is slow (generation=%j)', async (generation) => {
    const slow = write(path.join(dir, 'slow.jsonl'));
    const quick = write(path.join(dir, 'quick.jsonl'));
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      files: Object.assign(Object.create(LOCAL_AGENT_FILES), {
        realpath: async (file: string) => { if (file === slow) await gate; return LOCAL_AGENT_FILES.realpath(file); },
      }),
    });
    const hooks: Array<Promise<unknown>> = [];
    for (const [transcript, prompt] of [[slow, 'first'], [quick, 'second'], [quick, 'third']]) {
      hooks.push(dispatchHook({
        query: { provider: 'codex', tmuxSession: 'pt-ws-a-pane-b-tab-a', generation },
        body: { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: transcript, prompt },
      }));
      // Each one reaches the lock before the next arrives: the read that tells a subagent's hook comes before it.
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(status.applyAgentHookMeta).not.toHaveBeenCalled();
    open();
    await Promise.all(hooks);
    const prompts = (status.applyAgentHookMeta.mock.calls as unknown as Array<[string, string, { lastUserMessage: string }]>).map(([, , meta]) => meta.lastUserMessage);
    expect(prompts).toEqual(['first', 'second', 'third']);
  });

  it('a live hook\'s check ends at its request\'s one deadline, a replay\'s at its own bound', async () => {
    const file = write(path.join(dir, `rollout-${SID}.jsonl`));
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath: () => new Promise(() => {}) }) });
    // The tab's own session: no rollout read before the check, so only the check waits.
    status.agentSessionIdForTmuxSession.mockReturnValue(SID);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const [replayedAt, quiet, bound] of [[undefined, 1_400, 1_500], [1_790_648_000_000, TRANSCRIPT_PLACE_TIMEOUT_MS - 1, TRANSCRIPT_PLACE_TIMEOUT_MS]] as const) {
        status.applyAgentHookMeta.mockClear();
        let done = false;
        void dispatchHook({
          query: { provider: 'codex', tmuxSession: 'pt-ws-a-pane-b-tab-a', generation: 'g1' },
          body: { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: file, prompt: 'go' },
          replayedAt,
        }).then(() => { done = true; });
        // A live hook's check may use what is left of the 1.5 s, more than a replay's fixed bound, and no more.
        await vi.advanceTimersByTimeAsync(quiet);
        expect(done, `replayedAt=${replayedAt}`).toBe(false);
        await vi.advanceTimersByTimeAsync(bound - quiet);
        expect(done, `replayedAt=${replayedAt}`).toBe(true);
        const [, , meta] = status.applyAgentHookMeta.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
        expect(meta.jsonlPath).toBe(file);
      }
    } finally {
      vi.useRealTimers();
      status.agentSessionIdForTmuxSession.mockReturnValue(null);
    }
  });

  it('a path the agent side cannot read stays bound: unknown is never "no transcript"', async () => {
    const file = write(path.join(dir, `rollout-${SID}.jsonl`));
    failRealpath('ERUNNERDOWN');
    expect(await boundPath(file)).toBe(file);
  });
});
