import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';

// S5b2-2c: the claude and codex session lists read transcripts only through the agent side. A transcript the side
// refuses gives no entry, never an entry with empty or zero figures; a listing the side cannot make rejects (the
// caller's error state), never an empty list; an absent folder is an empty list.

const statsGate = vi.hoisted(() => ({ reject: new Set<string>() }));

vi.mock('@/lib/stats/jsonl-parser-codex', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/stats/jsonl-parser-codex')>();
  return {
    ...actual,
    readCodexSessionStats: async (jsonlPath: string) => {
      if (statsGate.reject.has(jsonlPath)) throw Object.assign(new Error('refused'), { code: 'agent-file-replaced' });
      return actual.readCodexSessionStats(jsonlPath);
    },
  };
});

const { listSessions, parseSessionMeta } = await import('@/lib/session-list');
const { clearCodexSessionListCache, listAllCodexSessions, listCodexSessionFiles, readCodexSessionHead } =
  await import('@/lib/codex-session-list');

const CWD = `/work/s5b2-2c-${process.pid}`;
const projectDir = () => path.join(os.homedir(), '.claude', 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'));

const claudeLine = (type: string, text: string, timestamp?: string) => JSON.stringify({
  type, ...(timestamp ? { timestamp } : {}), message: { role: type, content: text },
});

let outside: string;

beforeEach(async () => {
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-lists-outside-'));
  statsGate.reject.clear();
  clearCodexSessionListCache();
});

afterEach(async () => {
  await fs.rm(outside, { recursive: true, force: true });
  await fs.rm(projectDir(), { recursive: true, force: true });
  await fs.rm(path.join(os.homedir(), '.codex', 'sessions'), { recursive: true, force: true });
});

describe('session-list through the agent side', () => {
  const write = async (name: string, lines: string[]): Promise<string> => {
    await fs.mkdir(projectDir(), { recursive: true });
    const file = path.join(projectDir(), name);
    await fs.writeFile(file, lines.join('\n') + '\n');
    return file;
  };

  it('takes the start from the first stamped record, past an unstamped first line', async () => {
    const file = await write('a.jsonl', [
      JSON.stringify({ type: 'summary', summary: 'x' }),
      claudeLine('user', 'first question', '2026-11-30T10:00:00.000Z'),
      claudeLine('user', 'second question', '2026-11-30T10:05:00.000Z'),
    ]);
    const meta = await parseSessionMeta(file);
    expect(meta?.startedAt).toBe('2026-11-30T10:00:00.000Z');
    expect(meta?.firstMessage).toBe('first question');
    expect(meta?.turnCount).toBe(2);
    expect(Math.abs(Date.parse(meta?.lastActivityAt ?? '') - (await fs.stat(file)).mtimeMs)).toBeLessThan(1);
  });

  it('starts a session with no stamped record at its last activity', async () => {
    const file = await write('b.jsonl', [claudeLine('user', 'no stamp')]);
    const meta = await parseSessionMeta(file);
    expect(meta?.startedAt).toBe(meta?.lastActivityAt);
  });

  it('gives no meta for a transcript the side refuses (a link out of the root)', async () => {
    const target = path.join(outside, 'real.jsonl');
    await fs.writeFile(target, claudeLine('user', 'hidden', '2026-11-30T10:00:00.000Z') + '\n');
    await fs.mkdir(projectDir(), { recursive: true });
    const link = path.join(projectDir(), 'linked.jsonl');
    await fs.symlink(target, link);
    expect(await parseSessionMeta(link)).toBeNull();
    const listed = await listSessions('plain-session', CWD);
    expect(listed).toEqual([]);
  });

  it('lists an absent project folder as no sessions', async () => {
    expect(await listSessions('plain-session', `${CWD}-absent`)).toEqual([]);
  });

  it('rejects the listing when the agent side is down, never no sessions', async () => {
    await write('c.jsonl', [claudeLine('user', 'q', '2026-11-30T10:00:00.000Z')]);
    setAgentSide(null);
    await expect(listSessions('plain-session', CWD)).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });
});

describe('codex-session-list through the agent side', () => {
  const dayDir = () => {
    const today = new Date();
    return path.join(os.homedir(), '.codex', 'sessions', String(today.getFullYear()),
      String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0'));
  };

  const rollout = (id: string) => [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-11-30T10:00:00.000Z', payload: { id, cwd: CWD, timestamp: '2026-11-30T10:00:00.000Z' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hello codex' } }),
  ].join('\n') + '\n';

  const write = async (name: string, id: string): Promise<string> => {
    await fs.mkdir(dayDir(), { recursive: true });
    const file = path.join(dayDir(), name);
    await fs.writeFile(file, rollout(id));
    return file;
  };

  it('lists a rollout under the root', async () => {
    await write('rollout-a.jsonl', 'sess-a');
    const sessions = await listAllCodexSessions(2);
    expect(sessions.map((entry) => entry.sessionId)).toEqual(['sess-a']);
    expect(sessions[0].firstUserMessage).toBe('hello codex');
  });

  it('drops a rollout the side refuses, and one whose stats it cannot read: never an entry with no figures', async () => {
    await write('rollout-a.jsonl', 'sess-a');
    const refusedStats = await write('rollout-b.jsonl', 'sess-b');
    statsGate.reject.add(refusedStats);
    const target = path.join(outside, 'rollout-c.jsonl');
    await fs.writeFile(target, rollout('sess-c'));
    await fs.symlink(target, path.join(dayDir(), 'rollout-c.jsonl'));

    const sessions = await listAllCodexSessions(2);
    expect(sessions.map((entry) => entry.sessionId)).toEqual(['sess-a']);
  });

  it('marks a head the side refuses as unreadable, and an absent one as not', async () => {
    const target = path.join(outside, 'rollout-d.jsonl');
    await fs.writeFile(target, rollout('sess-d'));
    await fs.mkdir(dayDir(), { recursive: true });
    const link = path.join(dayDir(), 'rollout-d.jsonl');
    await fs.symlink(target, link);
    expect(await readCodexSessionHead(link)).toEqual({ sessionId: null, cwd: null, unreadable: true });
    expect(await readCodexSessionHead(path.join(dayDir(), 'absent.jsonl'))).toEqual({ sessionId: null, cwd: null });
    const file = await write('rollout-e.jsonl', 'sess-e');
    expect(await readCodexSessionHead(file)).toEqual({ sessionId: 'sess-e', cwd: CWD });
  });

  it('lists every rollout file, and rejects when the agent side is down', async () => {
    const file = await write('rollout-f.jsonl', 'sess-f');
    expect(await listCodexSessionFiles()).toEqual([file]);
    setAgentSide(null);
    await expect(listCodexSessionFiles()).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    await expect(listAllCodexSessions(2)).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });
});
