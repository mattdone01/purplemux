import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { readClaudeRuntimeSnapshot } from '@/lib/providers/claude/runtime-snapshot';
import { readCodexRuntimeSnapshot } from '@/lib/providers/codex/runtime-snapshot';
import { extractTurnMarker } from '@/lib/turn-end';
import { summarizeGrokEntries } from '@/lib/providers/grok/runtime-snapshot';
import { sourceOf } from './transcript-source-helper';

const writeJsonl = async (lines: unknown[]): Promise<string> => {
  // Under the Claude transcript root: the background ledger reads the file through the agent side (S5b2-2c).
  const root = path.join(os.homedir(), '.claude', 'projects');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'purplemux-runtime-snapshot-'));
  const filePath = path.join(dir, 'session.jsonl');
  await fs.writeFile(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8');
  return filePath;
};

describe('agent runtime snapshots', () => {
  it('keeps Claude JSONL snapshot behavior behind the Claude provider', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:37:01.000Z',
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Claude finished the task.' }],
          stop_reason: 'end_turn',
        },
      },
    ]);

    const snapshot = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath));

    expect(snapshot).toMatchObject({
      idle: true,
      stale: false,
      lastAssistantSnippet: 'Claude finished the task.',
      currentAction: { toolName: null, summary: 'Claude finished the task.' },
    });
  });

  it('reads Codex assistant snippets from event_msg agent_message records', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:37:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'implement it' },
      },
      {
        timestamp: '2026-05-02T07:37:02.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Codex finished the task.' },
      },
      {
        timestamp: '2026-05-02T07:37:03.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete' },
      },
    ]);

    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));

    expect(snapshot).toMatchObject({
      idle: true,
      stale: false,
      lastAssistantSnippet: 'Codex finished the task.',
      currentAction: null,
      reset: false,
    });
  });

  it('reports Codex in-flight command actions from unmatched exec begin events', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:38:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'run tests' },
      },
      {
        timestamp: '2026-05-02T07:38:02.000Z',
        type: 'event_msg',
        payload: { type: 'exec_command_begin', call_id: 'exec-1', command: 'pnpm test' },
      },
    ]);

    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));

    expect(snapshot.idle).toBe(false);
    expect(snapshot.currentAction).toEqual({ toolName: 'Bash', summary: '$ pnpm test' });
  });

  it('marks Codex snapshots as reset when a user message follows the last assistant output', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:39:01.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Previous answer.' },
      },
      {
        timestamp: '2026-05-02T07:39:02.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'next task' },
      },
    ]);

    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));

    expect(snapshot.reset).toBe(true);
    expect(snapshot.lastAssistantSnippet).toBe('Previous answer.');
    expect(snapshot.currentAction).toBeNull();
  });
});

describe('Claude snapshot — background work and turn tail', () => {
  const started = (id: string) => ({
    type: 'user',
    timestamp: '2026-09-26T05:00:00.000Z',
    message: { content: [{ type: 'tool_result', content: `Command running in background with ID: ${id}.` }] },
    toolUseResult: { backgroundTaskId: id },
  });
  const endTurn = (text: string) => ({
    type: 'assistant',
    timestamp: '2026-09-26T05:01:00.000Z',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  });
  const done = (id: string) => ({
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: '2026-09-26T05:02:00.000Z',
    content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`,
  });

  it('counts a background shell started 20 turns and >8 KB earlier', async () => {
    const turns = Array.from({ length: 20 }, (_, i) => endTurn(`turn ${i} ${'x'.repeat(2000)}`));
    const jsonlPath = await writeJsonl([started('bfar1'), ...turns]);
    const snapshot = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true, withBackground: true });
    expect(snapshot.openBackgroundTasks).toBe(1);
    expect(snapshot.openBackgroundTaskKinds).toEqual({ shell: 1, agent: 0, monitor: 0 });
    expect(snapshot.backgroundActivityAt).toBeNull();
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { withActivity: true, withBackground: true })).backgroundActivityAt).toEqual(expect.any(Number));
  });

  it('gives a null count when the ledger cannot be read, never zero open work (S5b2-2c, later_turn_end_unknown_tasks)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'purplemux-runtime-snapshot-out-'));
    const jsonlPath = path.join(dir, 'session.jsonl');
    await fs.writeFile(jsonlPath, `${JSON.stringify(started('bout1'))}\n${JSON.stringify(endTurn('waiting'))}\n`);
    // The test source reads the file; the ledger reads it through the agent side, which refuses a path off the roots.
    const snapshot = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true, withBackground: true });
    expect(snapshot.openBackgroundTasks).toBeNull();
    expect(snapshot.openBackgroundTaskKinds).toBeUndefined();
    // The reason is an error code for a log line, never a path or a raw message (#215 r2 (3)).
    expect(snapshot.backgroundUnreadReason).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(snapshot.backgroundUnreadReason).not.toContain(path.basename(dir));
  });

  it('ignores tasks started before the agent process (orphaned by a restart)', async () => {
    const jsonlPath = await writeJsonl([started('bold1'), endTurn('resumed')]);
    const processStart = Date.parse('2026-09-26T05:00:30.000Z');
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true, withBackground: true })).openBackgroundTasks).toBe(1);
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { tasksSince: processStart, withBackground: true })).openBackgroundTasks).toBe(0);
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { tasksSince: processStart - 60_000, withBackground: true })).openBackgroundTasks).toBe(1);
  });

  it('keeps the count on a cache hit and drops it once the task ends', async () => {
    const jsonlPath = await writeJsonl([started('b1'), endTurn('waiting')]);
    await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { withBackground: true });
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { withBackground: true })).openBackgroundTasks).toBe(1);
    await fs.appendFile(jsonlPath, JSON.stringify(done('b1')) + '\n');
    const after = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { withBackground: true });
    expect(after.openBackgroundTasks).toBe(0);
    expect(after.backgroundActivityAt).toBeNull();
  });

  it('reads no ledger unless asked (story 37: the snippet and metadata reads skip it)', async () => {
    const jsonlPath = await writeJsonl([started('bskip'), endTurn('waiting')]);
    const plain = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true });
    expect(plain.openBackgroundTasks).toBeUndefined();
    expect(plain.transcriptRead).toBe(true);
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true, withBackground: true })).openBackgroundTasks).toBe(1);
  });

  it('marks an unreadable transcript as not read (story 37), never as an empty read', async () => {
    const snapshot = await readClaudeRuntimeSnapshot(sourceOf('/nonexistent/pmux-story-37.jsonl'), { withBackground: true });
    expect(snapshot.transcriptRead).toBe(false);
    expect(snapshot.openBackgroundTasks).toBeUndefined();
  });

  it('returns the END of the last message as the tail, where the head snippet cuts it off', async () => {
    const text = `${'Long report line.\n'.repeat(40)}\nBLOCKED: gate red — needs X`;
    const jsonlPath = await writeJsonl([endTurn(text)]);
    const snapshot = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true });
    expect(snapshot.lastAssistantSnippet).not.toContain('BLOCKED:');
    expect(snapshot.lastAssistantTail?.endsWith('BLOCKED: gate red — needs X')).toBe(true);
    expect(snapshot.lastAssistantTail!.length).toBeLessThanOrEqual(600);
  });

  it('reads the tail of a final message longer than the 8 KB window', async () => {
    const text = `${'y'.repeat(20_000)}\nDONE: shipped`;
    const jsonlPath = await writeJsonl([endTurn('earlier'), endTurn(text)]);
    const snapshot = await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true });
    expect(snapshot.lastAssistantTail?.endsWith('DONE: shipped')).toBe(true);
  });

  it('has no tail once a new prompt follows the last answer', async () => {
    const jsonlPath = await writeJsonl([
      endTurn('DONE: old'),
      { type: 'user', timestamp: '2026-09-26T05:03:00.000Z', message: { content: 'next task' } },
    ]);
    expect((await readClaudeRuntimeSnapshot(sourceOf(jsonlPath), { force: true })).lastAssistantTail).toBeNull();
  });
});

describe('Codex and Grok turn tails', () => {
  it('returns the current turn\'s last Codex agent_message, newlines kept', async () => {
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-26T05:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'go' } },
      { timestamp: '2026-09-26T05:01:00.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Gate is red.\n\nBLOCKED: gate red — needs X' } },
      { timestamp: '2026-09-26T05:01:01.000Z', type: 'event_msg', payload: { type: 'task_complete' } },
    ]);
    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));
    expect(snapshot.lastAssistantTail?.split('\n').at(-1)).toBe('BLOCKED: gate red — needs X');
  });

  it('reads a Codex 0.157 turn end from task_complete.last_agent_message (no agent_message event exists)', async () => {
    // The shape of tab-qVoUnB's session (Codex 0.157.1, 28 Sep 12:23Z), ids trimmed: the answer is an
    // item_completed AgentMessage, a response_item assistant message, and task_complete.last_agent_message.
    const final = 'DONE: codex-eng-review idle, queue empty.';
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-28T12:23:07.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-09-28T12:23:10.835Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'End this turn with exactly: DONE: …' }] } },
      { timestamp: '2026-09-28T12:23:21.880Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', content: [{ type: 'str', text: final }], phase: 'final_answer' } } },
      { timestamp: '2026-09-28T12:23:21.882Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: final }], phase: 'final_answer' } },
      { timestamp: '2026-09-28T12:23:24.367Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: final } },
    ]);
    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));
    expect(snapshot.lastAssistantTail).toBe(final);
    expect(extractTurnMarker(snapshot.lastAssistantTail)).toEqual([final]);
  });

  it('reads a Codex 0.157 final answer before task_complete is written (the Stop hook runs first)', async () => {
    // Measured on tab-qVoUnB: task_complete lands ~2.5 s after the final answer; the stop path re-reads once at 500 ms.
    const final = 'Queue is empty.\n\nDONE: codex-eng-review idle, queue empty.';
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-28T12:23:07.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-09-28T12:23:15.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking the queue.' }], phase: 'commentary' } },
      { timestamp: '2026-09-28T12:23:21.882Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: final }], phase: 'final_answer' } },
    ]);
    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));
    expect(extractTurnMarker(snapshot.lastAssistantTail)).toEqual(['DONE: codex-eng-review idle, queue empty.']);
  });

  it('never takes a running Codex 0.157 turn\'s commentary for its end line (the final_answer phase check)', async () => {
    // Review r3 nit 1: without the phase check, the newest commentary of a RUNNING turn became the snippet and tail.
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-28T12:23:07.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-09-28T12:23:15.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE: not yet' }], phase: 'commentary' } },
    ]);
    const snapshot = await readCodexRuntimeSnapshot(sourceOf(jsonlPath));
    expect(snapshot.lastAssistantTail ?? null).toBeNull();
    expect(snapshot.lastAssistantSnippet ?? null).toBeNull();
  });

  it('takes no Codex 0.157 tail from a completed turn once a user message follows it', async () => {
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-28T12:23:24.367Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'DONE: old' } },
      { timestamp: '2026-09-28T12:30:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'next' } },
    ]);
    expect((await readCodexRuntimeSnapshot(sourceOf(jsonlPath))).lastAssistantTail ?? null).toBeNull();
  });

  it('takes no Codex 0.157 tail from an older turn once a newer turn has started', async () => {
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-28T12:23:24.367Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'DONE: old' } },
      { timestamp: '2026-09-28T12:30:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
    ]);
    expect((await readCodexRuntimeSnapshot(sourceOf(jsonlPath))).lastAssistantTail ?? null).toBeNull();
    const pascal = await writeJsonl([
      { timestamp: '2026-09-28T12:23:21.882Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE: old' }], phase: 'final_answer' } },
      { timestamp: '2026-09-28T12:30:00.000Z', type: 'event_msg', payload: { type: 'TurnStarted', turn_id: 't2' } },
    ]);
    expect((await readCodexRuntimeSnapshot(sourceOf(pascal))).lastAssistantTail ?? null).toBeNull();
  });

  it('has no Codex tail when the last event is a new user message', async () => {
    const jsonlPath = await writeJsonl([
      { timestamp: '2026-09-26T05:01:00.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'DONE: old' } },
      { timestamp: '2026-09-26T05:02:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'next' } },
    ]);
    expect((await readCodexRuntimeSnapshot(sourceOf(jsonlPath))).lastAssistantTail ?? null).toBeNull();
  });

  it('returns the Grok turn\'s last assistant message and none after a new prompt', () => {
    const base = { seq: 0, id: 'x' };
    const ended = summarizeGrokEntries([
      { ...base, type: 'user-message', timestamp: 1, text: 'go' },
      { ...base, type: 'assistant-message', timestamp: 2, markdown: 'Work done.\n\nBLOCKED: gate red — needs X' },
    ] as never, 3);
    expect(ended.lastAssistantTail?.split('\n').at(-1)).toBe('BLOCKED: gate red — needs X');
    const next = summarizeGrokEntries([
      { ...base, type: 'assistant-message', timestamp: 2, markdown: 'DONE: old' },
      { ...base, type: 'user-message', timestamp: 3, text: 'next' },
    ] as never, 4);
    expect(next.lastAssistantTail).toBeNull();
  });
});
