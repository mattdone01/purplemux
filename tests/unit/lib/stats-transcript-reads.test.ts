import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';

// S5b2-2c: the stats parsers read every transcript through the agent side's tail (the consult ruling, Option C). A
// file gone after the listing drops out; any other failed read rejects the whole reader with a
// TranscriptsUnreadableError, never a figure of 0, and nothing it computed reaches a cache.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});

const DAY = '2026-05-02';
const projects = () => path.join(mockHome.value, '.claude', 'projects', '-t');
const codexDay = () => path.join(mockHome.value, '.codex', 'sessions', '2026', '05', '02');

const claudeUser = (session: string, text = 'hello') => JSON.stringify({
  type: 'user', timestamp: `${DAY}T10:00:00.000Z`, sessionId: session, cwd: '/repo', message: { role: 'user', content: text },
});
const claudeAssistant = (session: string, id: string, input: number) => JSON.stringify({
  type: 'assistant', timestamp: `${DAY}T10:01:00.000Z`, sessionId: session,
  message: { id, model: 'claude-opus-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, output_tokens: 1 } },
});
/** About 700 KiB of lines no parser counts: the file is larger than one tail (512 KiB). */
const filler = () => Array.from({ length: 700 }, () => JSON.stringify({ type: 'progress', data: 'x'.repeat(1000) }));

const writeLines = async (file: string, lines: string[]) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${lines.join('\n')}\n`);
};

/** `file` becomes a link to a copy outside every root: the agent side refuses the read. */
const linkOutside = async (file: string) => {
  const target = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-stats-outside-')), path.basename(file));
  await fs.copyFile(file, target);
  await fs.rm(file);
  await fs.symlink(target, file);
};

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;

/** The agent side's tail fails with `code` for `target` only. */
const failTail = async (target: string, code: string) => {
  const files = await sideFiles();
  const real = files.tail.bind(files);
  return vi.spyOn(files, 'tail').mockImplementation(async (file, request) => {
    if (file === target) throw Object.assign(new Error(code), { code });
    return real(file, request);
  });
};

const codexRollout = (session: string, extra: string[] = []) => [
  JSON.stringify({ type: 'session_meta', timestamp: `${DAY}T03:00:00.000Z`,
    payload: { id: session, timestamp: `${DAY}T03:00:00.000Z`, cwd: '/repo' } }),
  JSON.stringify({ type: 'event_msg', timestamp: `${DAY}T03:00:01.000Z`, payload: { type: 'user_message', message: 'first' } }),
  ...extra,
  JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.2-codex' } }),
  JSON.stringify({ type: 'event_msg', timestamp: `${DAY}T03:05:00.000Z`, payload: { type: 'user_message', message: 'last' } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 50, total_tokens: 350 } } } }),
];
const CODEX_A = '11111111-1111-4111-8111-111111111111';
const CODEX_B = '22222222-2222-4222-8222-222222222222';

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-stats-reads-'));
  vi.resetModules();
  (globalThis as { __ptCodexStatsCache?: Map<string, unknown> }).__ptCodexStatsCache?.clear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('claude stats (jsonl-parser)', () => {
  const parser = () => import('@/lib/stats/jsonl-parser');

  it('parses a transcript larger than one tail in full', async () => {
    await writeLines(path.join(projects(), 's-big.jsonl'), [claudeUser('s-big'), ...filler(), claudeAssistant('s-big', 'm1', 7)]);
    const [session] = await (await parser()).parseAllSessions('all');
    expect(session).toMatchObject({ sessionId: 's-big', messageCount: 1, totalTokens: 8 });
  });

  it('rejects when a transcript is refused, never a zero figure', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a'), claudeAssistant('s-a', 'm1', 7)]);
    await writeLines(path.join(projects(), 's-b.jsonl'), [claudeUser('s-b'), claudeAssistant('s-b', 'm2', 9)]);
    await linkOutside(path.join(projects(), 's-b.jsonl'));
    const { parseAllSessions, parseAllProjects, parseTimestampsByDay } = await parser();
    await expect(parseAllSessions('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', unreadable: 1, total: 2 });
    await expect(parseAllProjects('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
    await expect(parseTimestampsByDay(new Set([DAY]))).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
  });

  it('drops a transcript gone after the listing', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a'), claudeAssistant('s-a', 'm1', 7)]);
    await writeLines(path.join(projects(), 's-gone.jsonl'), [claudeUser('s-gone')]);
    await failTail(path.join(projects(), 's-gone.jsonl'), 'ENOENT');
    expect((await (await parser()).parseAllSessions('all')).map((s) => s.sessionId)).toEqual(['s-a']);
  });

  it('rejects at once when the agent side is down', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a')]);
    await failTail(path.join(projects(), 's-a.jsonl'), 'ENOAGENTSIDE');
    await expect((await parser()).parseAllSessions('all')).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });

  it('lists through the agent side: an absent root is no data, a refused listing rejects', async () => {
    const { parseAllSessions } = await parser();
    expect(await parseAllSessions('all')).toEqual([]);
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a')]);
    const files = await sideFiles();
    vi.spyOn(files, 'list').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(parseAllSessions('all')).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('codex stats (jsonl-parser-codex)', () => {
  const parser = () => import('@/lib/stats/jsonl-parser-codex');
  const rollout = (session: string) => path.join(codexDay(), `rollout-2026-05-02T03-00-00-${session}.jsonl`);

  it('parses a transcript larger than one tail in full', async () => {
    await writeLines(rollout(CODEX_A), codexRollout(CODEX_A, filler()));
    const { parseCodexHistory, readCodexSessionStats } = await parser();
    expect((await parseCodexHistory('all')).map((entry) => entry.text)).toEqual(['last', 'first']);
    expect(await readCodexSessionStats(rollout(CODEX_A))).toMatchObject({ sessionId: CODEX_A, inputTokens: 300, outputTokens: 50 });
  });

  it('reads an absent file as null and rejects a refused one, which the cache never keeps', async () => {
    const { readCodexSessionStats, parseCodexJsonl, parseCodexSessions } = await parser();
    expect(await readCodexSessionStats(rollout(CODEX_A))).toBeNull();
    await writeLines(rollout(CODEX_A), codexRollout(CODEX_A));
    await writeLines(rollout(CODEX_B), codexRollout(CODEX_B));
    await linkOutside(rollout(CODEX_B));
    await expect(readCodexSessionStats(rollout(CODEX_B))).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
    const cache = (globalThis as { __ptCodexStatsCache?: Map<string, unknown> }).__ptCodexStatsCache;
    expect(cache?.has(rollout(CODEX_B))).toBe(false);
    await expect(parseCodexJsonl('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', unreadable: 1, total: 2 });
    await expect(parseCodexSessions('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
  });

  it('drops a transcript gone after the listing', async () => {
    await writeLines(rollout(CODEX_A), codexRollout(CODEX_A));
    await writeLines(rollout(CODEX_B), codexRollout(CODEX_B));
    await failTail(rollout(CODEX_B), 'ENOENT');
    const stats = await (await parser()).parseCodexJsonl('all');
    expect(stats.sessions.map((s) => s.sessionId)).toEqual([CODEX_A]);
    expect(stats.totals.sessions).toBe(1);
  });
});

describe('the stats cache (stats-cache)', () => {
  const cacheFile = () => path.join(mockHome.value, '.purplemux', 'stats', 'cache.json');

  it('writes nothing and keeps nothing in memory after an unreadable transcript', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a'), claudeAssistant('s-a', 'm1', 7)]);
    await writeLines(path.join(projects(), 's-b.jsonl'), [claudeUser('s-b'), claudeAssistant('s-b', 'm2', 9)]);
    await linkOutside(path.join(projects(), 's-b.jsonl'));
    const { getStatsCache } = await import('@/lib/stats/stats-cache');
    await expect(getStatsCache()).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
    await expect(fs.access(cacheFile())).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.rm(path.join(projects(), 's-b.jsonl'));
    const stats = await getStatsCache();
    expect(stats.totalMessages).toBe(1);
    await expect(fs.access(cacheFile())).resolves.toBeUndefined();
  });
});

describe('the workspace homes an aggregate lists (S5b2-2c r1 (2))', () => {
  const cacheFile = () => path.join(mockHome.value, '.purplemux', 'stats', 'cache.json');
  const workspaces = () => path.join(mockHome.value, '.purplemux', 'workspaces');

  /** The agent side fails `op` for `target` only, with `code`. */
  const failOn = async (op: 'list' | 'stat', target: string, code: string) => {
    const files = await sideFiles();
    const real = (files[op] as (file: string) => Promise<unknown>).bind(files);
    return vi.spyOn(files, op).mockImplementation((async (file: string, ...rest: unknown[]) => {
      if (file === target) throw Object.assign(new Error(code), { code });
      return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as never);
  };

  it('a refused workspaces listing rejects the stats cache, which writes nothing', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a'), claudeAssistant('s-a', 'm1', 7)]);
    await fs.mkdir(path.join(workspaces(), 'ws-1', 'claude-home'), { recursive: true });
    await failOn('list', workspaces(), 'EACCES');
    const { getStatsCache } = await import('@/lib/stats/stats-cache');
    await expect(getStatsCache()).rejects.toMatchObject({ code: 'EACCES' });
    await expect(fs.access(cacheFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a refused stat of one workspace home rejects too; an absent folder or home is none', async () => {
    await fs.mkdir(path.join(workspaces(), 'ws-1', 'claude-home'), { recursive: true });
    await fs.mkdir(path.join(workspaces(), 'ws-2'), { recursive: true });
    const { listClaudeProjectsDirs, listWorkspaceClaudeHomes } = await import('@/lib/workspace-home');
    expect(await listClaudeProjectsDirs()).toEqual([
      path.join(mockHome.value, '.claude', 'projects'), path.join(workspaces(), 'ws-1', 'claude-home', 'projects'),
    ]);
    await failOn('stat', path.join(workspaces(), 'ws-1', 'claude-home'), 'EACCES');
    await expect(listClaudeProjectsDirs()).rejects.toMatchObject({ code: 'EACCES' });
    // Session detection keeps its own listing: a home it cannot see is one it does not scan.
    expect(await listWorkspaceClaudeHomes()).toEqual([]);
    vi.restoreAllMocks();
    await fs.rm(workspaces(), { recursive: true });
    expect(await listClaudeProjectsDirs()).toEqual([path.join(mockHome.value, '.claude', 'projects')]);
  });

  it('a refused listing removes no session stats: the orphan cleanup stops', async () => {
    const statsDir = path.join(mockHome.value, '.purplemux', 'session-stats');
    await fs.mkdir(statsDir, { recursive: true });
    const kept = path.join(statsDir, '11111111-1111-4111-8111-111111111111.json');
    await fs.writeFile(kept, '{}');
    await fs.mkdir(workspaces(), { recursive: true });
    await failOn('list', workspaces(), 'EACCES');
    const { cleanupOrphanSessionStats } = await import('@/lib/session-stats');
    await cleanupOrphanSessionStats();
    await expect(fs.access(kept)).resolves.toBeUndefined();
    vi.restoreAllMocks();
    // A projects folder the listing cannot read (EACCES) stops the cleanup too; an absent one is no transcripts.
    await fs.mkdir(path.dirname(projects()), { recursive: true });
    await fs.chmod(path.dirname(projects()), 0o000);
    try {
      await cleanupOrphanSessionStats();
      await expect(fs.access(kept)).resolves.toBeUndefined();
    } finally {
      await fs.chmod(path.dirname(projects()), 0o700);
    }
    await fs.rm(path.dirname(projects()), { recursive: true });
    await cleanupOrphanSessionStats();
    await expect(fs.access(kept)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the daily report (daily-report-builder)', () => {
  it('rejects on an unreadable transcript and caches no report', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a')]);
    await linkOutside(path.join(projects(), 's-a.jsonl'));
    const { generateDailyReport, CACHE_DIR } = await import('@/lib/stats/daily-report-builder');
    await expect(generateDailyReport(DAY)).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
    await expect(fs.readdir(CACHE_DIR)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports no activity only when every transcript read', async () => {
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a')]);
    const { generateDailyReport } = await import('@/lib/stats/daily-report-builder');
    expect((await generateDailyReport('2026-05-03')).brief).toBe('No activity recorded.');
  });
});

describe('the prompt history (history-parser)', () => {
  const history = () => path.join(mockHome.value, '.claude', 'history.jsonl');
  const entry = (display: string) => JSON.stringify({ display, timestamp: Date.parse(`${DAY}T10:00:00.000Z`), project: '/repo' });

  it('reads an absent history as no history, and a history larger than one tail in full', async () => {
    const { parseHistory } = await import('@/lib/stats/history-parser');
    expect((await parseHistory('all')).totalEntries).toBe(0);
    await writeLines(history(), [entry('/first'), ...filler(), entry('/last')]);
    expect((await parseHistory('all')).topCommands.map((c) => c.command).sort()).toEqual(['/first', '/last']);
  });

  it('rejects a refused history, never an empty one', async () => {
    await writeLines(history(), [entry('/first')]);
    await linkOutside(history());
    const { parseHistory } = await import('@/lib/stats/history-parser');
    await expect(parseHistory('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
  });
});

describe('the aggregated stats (stats-aggregator)', () => {
  it('gives a failed provider no daily figure: null, never 0', async () => {
    await writeLines(path.join(codexDay(), `rollout-2026-05-02T03-00-00-${CODEX_A}.jsonl`), codexRollout(CODEX_A));
    await writeLines(path.join(projects(), 's-a.jsonl'), [claudeUser('s-a')]);
    await linkOutside(path.join(projects(), 's-a.jsonl'));
    const stats = await (await import('@/lib/stats/stats-aggregator')).aggregateStats('all');
    expect(stats.errors.map((e) => e.provider)).toEqual(['claude']);
    expect(stats.daily).toEqual([
      { date: DAY, claudeTokens: null, claudeSessions: null, codexTokens: 250, codexSessions: 1 },
    ]);
  });
});
