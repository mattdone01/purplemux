import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { readClaudeSessionHistoryStats } from '@/lib/providers/claude/session-history-stats';
import { readCodexSessionHistoryStats } from '@/lib/providers/codex/session-history-stats';

/** The transcript roots, where the agent side reads a transcript (S5b2-2c). */
const CLAUDE_ROOT = (): string => path.join(os.homedir(), '.claude', 'projects');
const CODEX_ROOT = (): string => path.join(os.homedir(), '.codex', 'sessions');

const writeJsonl = async (lines: unknown[], root: string = CLAUDE_ROOT()): Promise<string> => {
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'purplemux-history-stats-'));
  const filePath = path.join(dir, 'session.jsonl');
  await fs.writeFile(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8');
  return filePath;
};

describe('agent session history stats', () => {
  it('preserves Claude history stats parsing', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:37:01.000Z',
        type: 'user',
        message: { content: [{ type: 'text', text: 'Please edit a file' }] },
      },
      {
        timestamp: '2026-05-02T07:37:02.000Z',
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Edit', input: { file_path: '/workspace/app.ts', old_string: 'a', new_string: 'b' } },
            { type: 'text', text: 'Updated the file.' },
          ],
        },
      },
      {
        timestamp: '2026-05-02T07:37:03.000Z',
        type: 'system',
        subtype: 'turn_duration',
        durationMs: 2000,
      },
    ]);

    const stats = await readClaudeSessionHistoryStats(jsonlPath);

    expect(stats).toMatchObject({
      lastUserText: 'Please edit a file',
      lastAssistantText: 'Updated the file.',
      firstUserTs: Date.parse('2026-05-02T07:37:01.000Z'),
      lastAssistantTs: Date.parse('2026-05-02T07:37:02.000Z'),
      turnDurationMs: 2000,
      toolUsage: { Edit: 1 },
      touchedFiles: ['/workspace/app.ts'],
    });
  });

  it('extracts Codex prompt, result, tools, and touched files', async () => {
    const jsonlPath = await writeJsonl([
      {
        timestamp: '2026-05-02T07:38:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Implement Codex stats' },
      },
      {
        timestamp: '2026-05-02T07:38:02.000Z',
        type: 'event_msg',
        payload: { type: 'exec_command_begin', call_id: 'exec-1', command: 'pnpm test' },
      },
      {
        timestamp: '2026-05-02T07:38:03.000Z',
        type: 'event_msg',
        payload: { type: 'exec_command_end', call_id: 'exec-1', exit_code: 0, duration: { secs: 1, nanos: 500_000_000 } },
      },
      {
        timestamp: '2026-05-02T07:38:04.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'patch-1',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch\n',
        },
      },
      {
        timestamp: '2026-05-02T07:38:05.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Implemented Codex stats.' },
      },
      {
        timestamp: '2026-05-02T07:38:06.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete' },
      },
    ], CODEX_ROOT());

    const stats = await readCodexSessionHistoryStats(jsonlPath);

    expect(stats).toMatchObject({
      lastUserText: 'Implement Codex stats',
      lastAssistantText: 'Implemented Codex stats.',
      firstUserTs: Date.parse('2026-05-02T07:38:01.000Z'),
      lastAssistantTs: Date.parse('2026-05-02T07:38:05.000Z'),
      turnDurationMs: 1500,
      toolUsage: { Bash: 1, apply_patch: 1 },
      touchedFiles: ['src/app.ts'],
    });
  });

  // S5b2-2c: the bytes come through the agent side. A file it refuses gives no figure: no timestamp, text or duration.
  it.each([
    ['claude', readClaudeSessionHistoryStats, CLAUDE_ROOT],
    ['codex', readCodexSessionHistoryStats, CODEX_ROOT],
  ] as const)('%s: a transcript outside the roots, or a link out of them, gives no figure', async (_name, read, root) => {
    const lines = [
      { timestamp: '2026-05-02T07:38:01.000Z', type: 'user', message: { content: [{ type: 'text', text: 'x' }] } },
      { timestamp: '2026-05-02T07:38:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'x' } },
    ];
    const outside = await writeJsonl(lines, path.join(os.tmpdir(), 'purplemux-history-out'));
    const link = path.join(path.dirname(await writeJsonl([], root())), 'link.jsonl');
    await fs.symlink(outside, link);
    for (const file of [outside, link]) {
      expect(await read(file)).toEqual({
        toolUsage: {}, touchedFiles: [], lastAssistantText: null, lastUserText: null,
        firstUserTs: null, lastAssistantTs: null, turnDurationMs: null,
      });
    }
    expect((await read(await writeJsonl(lines, root()))).firstUserTs).toBe(Date.parse('2026-05-02T07:38:01.000Z'));
  });

  it('reads the last 128 KiB of a large transcript in one bounded tail', async () => {
    const filler = { type: 'assistant', message: { content: [{ type: 'text', text: 'y'.repeat(200_000) }] } };
    const last = { timestamp: '2026-05-02T07:39:00.000Z', type: 'user', message: { content: [{ type: 'text', text: 'last ask' }] } };
    const stats = await readClaudeSessionHistoryStats(await writeJsonl([filler, last]));
    expect(stats.lastUserText).toBe('last ask');
  });
});
