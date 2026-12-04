import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSide } from '@/lib/agent-side';
import { HOOK_MAX_TIME_SECONDS } from '@/lib/hook-scripts';
import {
  isCodexSubagentHook,
  isSubagentSessionMeta,
  resetSubagentTranscriptCache,
  ROLLOUT_READ_TIMEOUT_MS,
  transcriptIsSubagent,
} from '@/lib/providers/codex/subagent-hook';

// Measured 2026-09-29 (tab-QizeO4): root 01a0eacc…, its native subagent 01a0eae0… (agent path
// /root/pass2_settle_ruling). The subagent's hooks re-keyed the root's tab.
const ROOT = '01a0eacc-66cd-7700-a4ae-72adbd13aa58';
const CHILD = '01a0eae0-a62b-79e1-b096-5c959155263e';

// Real session_meta lines are 20-30 KB (base instructions); pad past the old 64 KB read cap.
const PADDING = 'x'.repeat(70 * 1024);
const rootMeta = { type: 'session_meta', payload: { id: ROOT, source: 'cli', thread_source: 'user', base_instructions: PADDING } };
const childMeta = {
  type: 'session_meta',
  payload: {
    id: CHILD,
    source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_path: '/root/pass2_settle_ruling' } } },
    thread_source: 'subagent',
    base_instructions: PADDING,
  },
};

describe('Codex subagent hooks', () => {
  let dir: string;
  const transcript = (session: string, meta: unknown | null) => {
    const file = path.join(dir, `rollout-2026-09-29T01-34-19-${session}.jsonl`);
    fs.writeFileSync(file, meta === null ? '' : `${JSON.stringify(meta)}\n{"type":"event_msg"}\n`);
    return file;
  };

  beforeEach(() => {
    // A hook-named transcript is read only under ~/.codex/sessions (S10); HOME is the worker's isolated home.
    const sessions = path.join(os.homedir(), '.codex', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    dir = fs.mkdtempSync(path.join(sessions, 'pmux-codex-subagent-'));
    resetSubagentTranscriptCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads a subagent's session_meta, and a root's", () => {
    expect(isSubagentSessionMeta(JSON.stringify(childMeta))).toBe(true);
    expect(isSubagentSessionMeta(JSON.stringify({ ...childMeta, payload: { id: CHILD, thread_source: 'subagent' } }))).toBe(true);
    expect(isSubagentSessionMeta(JSON.stringify(rootMeta))).toBe(false);
    expect(isSubagentSessionMeta('{"type":"event_msg"}')).toBe(false);
    expect(isSubagentSessionMeta('not json')).toBe(false);
  });

  it("the root's own hook is the root's", async () => {
    expect(await isCodexSubagentHook({ hook_event_name: 'Stop', session_id: ROOT, transcript_path: transcript(ROOT, rootMeta) }, ROOT)).toBe(false);
  });

  it('a hook whose transcript names another session than its session_id is a subagent (the case measured)', async () => {
    const childTranscript = transcript(CHILD, childMeta);

    expect(await isCodexSubagentHook({ hook_event_name: 'PostToolUse', session_id: ROOT, transcript_path: childTranscript }, ROOT)).toBe(true);
  });

  it("a subagent's permission prompt is a subagent hook like the others (option C)", async () => {
    const childTranscript = transcript(CHILD, childMeta);

    expect(await isCodexSubagentHook({ hook_event_name: 'PermissionRequest', session_id: ROOT, transcript_path: childTranscript }, ROOT))
      .toBe(true);
  });

  it('a subagent reporting its own id is known by its session_meta, past a 64 KB first line', async () => {
    expect(await isCodexSubagentHook({ hook_event_name: 'PreToolUse', session_id: CHILD, transcript_path: transcript(CHILD, childMeta) }, ROOT))
      .toBe(true);
  });

  it("the session_meta rule never drops the tab's own bound session, nor a resume", async () => {
    const childTranscript = transcript(CHILD, childMeta);

    expect(await isCodexSubagentHook({ hook_event_name: 'PostToolUse', session_id: CHILD, transcript_path: childTranscript }, CHILD)).toBe(false);
    expect(await isCodexSubagentHook(
      { hook_event_name: 'SessionStart', source: 'resume', session_id: CHILD, transcript_path: childTranscript },
      ROOT,
    )).toBe(false);
  });

  it('a transcript not written yet, or empty, is not a subagent, and is not cached', async () => {
    const missing = path.join(dir, `rollout-x-${ROOT}.jsonl`);
    expect(await transcriptIsSubagent(missing)).toBe(false);
    fs.writeFileSync(missing, `${JSON.stringify(childMeta)}\n`);
    expect(await transcriptIsSubagent(missing)).toBe(true);
    const empty = transcript(ROOT, null);
    expect(await transcriptIsSubagent(empty)).toBe(false);
  });

  it('a transcript the agent side cannot read rejects with its code, and is not cached (S5b2-2d 4b)', async () => {
    const file = transcript(CHILD, childMeta);
    const hook = { hook_event_name: 'PreToolUse', session_id: CHILD, transcript_path: file };
    const tail = vi.spyOn(agentSide().files, 'tail').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await expect(isCodexSubagentHook(hook, ROOT)).rejects.toMatchObject({ name: 'RolloutUnreadableError', code: 'EIO' });
    tail.mockRestore();
    expect(await isCodexSubagentHook(hook, ROOT)).toBe(true);
  });

  it('a read that hangs rejects within the bound, which leaves the hook script time to see the answer', async () => {
    // A POST past HOOK_MAX_TIME_SECONDS is cut, and an event cut after the connect is never spooled.
    expect(ROLLOUT_READ_TIMEOUT_MS).toBeLessThanOrEqual((HOOK_MAX_TIME_SECONDS * 1_000) / 2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(agentSide().files, 'tail').mockReturnValue(new Promise(() => {}));
    const answer = transcriptIsSubagent(transcript(CHILD, childMeta)).then(String, (error: { code: string }) => error.code);
    await vi.advanceTimersByTimeAsync(ROLLOUT_READ_TIMEOUT_MS);
    expect(await answer).toBe('ETIMEDOUT');
  });

  it("the bound session's hook, a resume and a transcript that names another session need no read", async () => {
    const file = transcript(CHILD, childMeta);
    const tail = vi.spyOn(agentSide().files, 'tail').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
    expect(await isCodexSubagentHook({ hook_event_name: 'Stop', session_id: CHILD, transcript_path: file }, CHILD)).toBe(false);
    expect(await isCodexSubagentHook({ hook_event_name: 'SessionStart', source: 'resume', session_id: CHILD, transcript_path: file }, ROOT)).toBe(false);
    expect(await isCodexSubagentHook({ hook_event_name: 'PostToolUse', session_id: ROOT, transcript_path: file }, ROOT)).toBe(true);
    expect(tail).not.toHaveBeenCalled();
  });

  it('a transcript outside ~/.codex/sessions is never read, so it is not a subagent (S10)', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-codex-outside-'));
    try {
      const outside = path.join(outsideDir, `rollout-x-${CHILD}.jsonl`);
      fs.writeFileSync(outside, `${JSON.stringify(childMeta)}\n`);
      expect(await transcriptIsSubagent(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('a hook without a transcript is the root', async () => {
    expect(await isCodexSubagentHook({ hook_event_name: 'SessionStart', session_id: ROOT }, null)).toBe(false);
  });
});
