import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S5b2-2d part 7c-2 (#210 r1 (2)): a codex hook whose transcript is under no root known asks the agent side for the
// codex root's real path again. It asks beside the rollout read, never after it, so the two waits are one.

const status = vi.hoisted(() => ({
  applyAgentHookMeta: vi.fn(() => ({ tabId: 'tab-a', cliState: 'busy' })),
  handleProviderEvent: vi.fn(),
  handleToolCall: vi.fn(),
  codexLaunchLifecycle: vi.fn(() => null),
  recordSkippedReplay: vi.fn(),
  agentSessionIdForTmuxSession: vi.fn((): string | null => null),
  jsonlPathForTmuxSession: vi.fn((): string | null => null),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => status }));
vi.mock('@/lib/providers/codex/launch-lifecycle', () => {
  const run = async (_session: string, _hook: unknown, work: () => unknown) => ({ ok: true, value: await work() });
  return { withReplayedCodexHookGeneration: run, withValidatedCodexHookGeneration: run, withValidatedLegacyCodexHook: run };
});
const rollout = vi.hoisted(() => ({ readMs: 0 }));
vi.mock('@/lib/providers/codex/subagent-hook', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/codex/subagent-hook')>();
  return { ...actual, isCodexSubagentHook: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), rollout.readMs)) };
});

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const { dispatchHook } = await import('@/lib/hook-dispatch');
const { resetRootReals, ROOT_REAL_TIMEOUT_MS } = await import('@/lib/transcript-root-reals');

const SID = '01a008c1-bb96-71d1-9769-b63ff478fd9f';
const ROOT = path.join(os.homedir(), '.codex', 'sessions');
let outside = '';

beforeEach(() => {
  vi.clearAllMocks();
  fs.mkdirSync(ROOT, { recursive: true });
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-codex-timing-'));
  resetRootReals();
  // the root refresh never answers; every other real path does at once
  let rootAsked = false;
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    files: Object.assign(Object.create(LOCAL_AGENT_FILES), {
      realpath: (asked: string) => {
        if (asked === ROOT && !rootAsked) {
          rootAsked = true;
          return new Promise(() => {});
        }
        return LOCAL_AGENT_FILES.realpath(asked);
      },
    }),
  });
});
afterEach(() => {
  setAgentSide(null);
  resetRootReals();
  fs.rmSync(outside, { recursive: true, force: true });
});

const hookTime = async (): Promise<number> => {
  const transcript = path.join(outside, `rollout-${SID}.jsonl`);
  fs.writeFileSync(transcript, '');
  const started = Date.now();
  await dispatchHook({
    query: { provider: 'codex', tmuxSession: 'pt-ws-a-pane-b-tab-a', generation: 'g1' },
    body: { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: transcript, prompt: 'go' },
  });
  expect(status.applyAgentHookMeta).toHaveBeenCalledTimes(1);
  return Date.now() - started;
};

describe('the root refresh of a codex hook', () => {
  it('runs beside a 900 ms rollout read: a hung refresh ends the hook in about 1 s, not 1.9 s', async () => {
    rollout.readMs = 900;
    const elapsed = await hookTime();
    expect(elapsed).toBeGreaterThanOrEqual(ROOT_REAL_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(ROOT_REAL_TIMEOUT_MS + 400);
  });

  it('a quick rollout read still waits for the refresh, at most its own limit', async () => {
    rollout.readMs = 0;
    const elapsed = await hookTime();
    expect(elapsed).toBeLessThan(ROOT_REAL_TIMEOUT_MS + 400);
  });
});
