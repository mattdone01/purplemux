import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { codexHookEvents } from '@/lib/providers/codex/hook-events';
import {
  findCodexSessionById,
  watchSessionsDir,
} from '@/lib/providers/codex/session-detection';
import type { ISessionInfo } from '@/types/timeline';

describe('codex watchSessionsDir', () => {
  it('forwards matching hook session-info events and unsubscribes on stop', () => {
    const info: ISessionInfo = {
      status: 'running',
      sessionId: '11111111-1111-4111-8111-111111111111',
      jsonlPath: '/tmp/rollout-11111111-1111-4111-8111-111111111111.jsonl',
      pid: null,
      startedAt: null,
      cwd: '/tmp/project',
    };
    const onChange = vi.fn();
    const watcher = watchSessionsDir(12345, onChange, {
      skipInitial: true,
      tmuxSession: 'target-session',
    });

    codexHookEvents.emit('session-info', 'other-session', info);
    expect(onChange).not.toHaveBeenCalled();

    codexHookEvents.emit('session-info', 'target-session', info);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(info);

    watcher.stop();
    codexHookEvents.emit('session-info', 'target-session', info);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('findCodexSessionById', () => {
  it('resolves a Codex session by id without using cwd recency', async () => {
    const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purplemux-codex-session-id-'));
    const dayDir = path.join(sessionsRoot, '2026', '05', '02');
    await fs.mkdir(dayDir, { recursive: true });

    const sessionId = '44444444-4444-4444-8444-444444444444';
    const jsonlPath = path.join(dayDir, `rollout-2026-05-02T03-00-00-${sessionId}.jsonl`);
    await fs.writeFile(jsonlPath, JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-05-02T03:00:00.000Z',
      payload: {
        id: sessionId,
        timestamp: '2026-05-02T03:00:00.000Z',
        cwd: '/tmp/project-a',
      },
    }) + '\n');

    const session = await findCodexSessionById(sessionId, {
      sessionsRoot,
      daysBack: 1,
      now: new Date('2026-05-02T12:00:00.000Z'),
    });

    expect(session?.sessionId).toBe(sessionId);
    expect(session?.jsonlPath).toBe(jsonlPath);
  });

  it('reads a rollout only inside the sessions root: a link out of it is skipped (S10)', async () => {
    const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'purplemux-codex-link-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'purplemux-codex-outside-'));
    const dayDir = path.join(sessionsRoot, '2026', '05', '02');
    await fs.mkdir(dayDir, { recursive: true });
    const projectCwd = '/tmp/project-link';
    const meta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: projectCwd } }) + '\n';
    const insidePath = path.join(dayDir, 'rollout-inside-55555555-5555-4555-8555-555555555555.jsonl');
    await fs.writeFile(insidePath, meta('55555555-5555-4555-8555-555555555555'));
    const outsidePath = path.join(outsideDir, 'rollout-outside.jsonl');
    await fs.writeFile(outsidePath, meta('66666666-6666-4666-8666-666666666666'));
    // The link's name holds the outside session's id, so the id lookup reads it, and the rule refuses it.
    const linkPath = path.join(dayDir, 'rollout-link-66666666-6666-4666-8666-666666666666.jsonl');
    await fs.symlink(outsidePath, linkPath);
    await fs.utimes(insidePath, new Date('2026-05-02T01:00:00.000Z'), new Date('2026-05-02T01:00:00.000Z'));
    await fs.utimes(outsidePath, new Date('2026-05-02T02:00:00.000Z'), new Date('2026-05-02T02:00:00.000Z'));

    const options = { sessionsRoot, daysBack: 1, now: new Date('2026-05-02T12:00:00.000Z') };

    expect((await findCodexSessionById('55555555-5555-4555-8555-555555555555', options))?.jsonlPath).toBe(insidePath);
    expect(await findCodexSessionById('66666666-6666-4666-8666-666666666666', options)).toBeNull();
  });
});
