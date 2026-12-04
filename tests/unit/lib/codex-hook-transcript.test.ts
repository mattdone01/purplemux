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
  const run = async (_session: string, _generation: unknown, work: () => unknown) => ({ ok: true, value: await work() });
  return { withReplayedCodexHookGeneration: run, withValidatedCodexHookGeneration: run, withValidatedLegacyCodexHook: run };
});

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const { codexTranscriptPlace } = await import('@/lib/providers/codex/hook-transcript');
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

  it.each([['ENOENT', 'outside'], ['ENOTDIR', 'outside'], ['ELOOP', 'outside'], ['ERUNNERDOWN', 'unread'], ['ETIMEDOUT', 'unread'], ['EACCES', 'unread']])(
    'a root whose real path fails with %s is %s', async (code, place) => {
      failRealpath(code);
      expect(await codexTranscriptPlace(path.join(dir, 'a.jsonl'))).toBe(place);
    },
  );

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

  it('a path the agent side cannot read stays bound: unknown is never "no transcript"', async () => {
    const file = write(path.join(dir, `rollout-${SID}.jsonl`));
    failRealpath('ERUNNERDOWN');
    expect(await boundPath(file)).toBe(file);
  });
});
