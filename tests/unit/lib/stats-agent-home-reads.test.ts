import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';

// S5b2-2d (stats): the facets, the stats cache's file count, the orphan cleanup of session stats and the grok usage
// list and read the agents' home through the agent side. An absent folder or file is no data; a listing, a stat or a
// read the side cannot make rejects, so no route shows a part of the data, or none, as the whole.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});

const facetsDir = () => path.join(mockHome.value, '.claude', 'usage-data', 'facets');
const projects = () => path.join(mockHome.value, '.claude', 'projects', '-t');
const workspaces = () => path.join(mockHome.value, '.purplemux', 'workspaces');
const statsDir = () => path.join(mockHome.value, '.purplemux', 'session-stats');

const facet = (session: string, outcome = 'achieved') => JSON.stringify({
  session_id: session, outcome, session_type: 'single_task', goal_categories: { debugging: 2 }, user_satisfaction_counts: { happy: 1 },
  claude_helpfulness: 'very', brief_summary: `summary ${session}`,
});

const writeFile = async (file: string, content: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;

/** The agent side fails `op` for `target` only, with `code`; every other call is the real one. */
const failOn = async (op: 'list' | 'stat' | 'tail', target: string, code: string) => {
  const files = await sideFiles();
  const real = (files[op] as (...args: unknown[]) => Promise<unknown>).bind(files);
  return vi.spyOn(files, op).mockImplementation((async (file: string, ...rest: unknown[]) => {
    if (file === target) throw Object.assign(new Error(code), { code });
    return real(file, ...rest);
  }) as never);
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-stats-home-'));
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the facets (facets-parser)', () => {
  const parse = async (period: 'all' | '7d' = 'all') => (await import('@/lib/stats/facets-parser')).parseAllFacets(period);

  it('reads each facet through the agent side; an absent folder is no facets', async () => {
    expect(await parse()).toEqual([]);
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await writeFile(path.join(facetsDir(), 'notes.txt'), 'not a facet');
    const tail = vi.spyOn(await sideFiles(), 'tail');
    const facets = await parse();
    expect(facets).toMatchObject([{ sessionId: 's-1', outcome: 'achieved', goalCategories: { debugging: 2 }, summary: 'summary s-1' }]);
    expect(tail.mock.calls.map(([file]) => file)).toEqual([path.join(facetsDir(), 's-1.json')]);
  });

  it('rejects a refused listing, never no facets', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await failOn('list', facetsDir(), 'EACCES');
    await expect(parse()).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('rejects when one facet is unreadable (a refused read or stat), never a part of the facets', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await writeFile(path.join(facetsDir(), 's-2.json'), facet('s-2'));
    const tail = await failOn('tail', path.join(facetsDir(), 's-2.json'), 'EIO');
    await expect(parse()).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', code: 'EIO', unreadable: 1, total: 2 });
    tail.mockRestore();
    await failOn('stat', path.join(facetsDir(), 's-1.json'), 'EACCES');
    await expect(parse()).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', code: 'EACCES' });
  });

  it('refuses a facet that is a link out of the agent home', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-facet-outside-'));
    try {
      await writeFile(path.join(outside, 's-x.json'), facet('s-x'));
      await fs.mkdir(facetsDir(), { recursive: true });
      await fs.symlink(path.join(outside, 's-x.json'), path.join(facetsDir(), 's-x.json'));
      await expect(parse()).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('drops a facet gone after the listing', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await writeFile(path.join(facetsDir(), 's-2.json'), facet('s-2'));
    await failOn('stat', path.join(facetsDir(), 's-2.json'), 'ENOENT');
    expect((await parse()).map((entry) => entry.sessionId)).toEqual(['s-1']);
  });

  it('drops a facet whose read finds it gone (ENOENT before the pin): absent, never unreadable', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await writeFile(path.join(facetsDir(), 's-2.json'), facet('s-2'));
    await failOn('tail', path.join(facetsDir(), 's-2.json'), 'ENOENT');
    expect((await parse()).map((entry) => entry.sessionId)).toEqual(['s-1']);
  });

  it('skips a folder named *.json, as the fs read did, and reads the facets beside it', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await fs.mkdir(path.join(facetsDir(), 'dir.json'));
    const tail = vi.spyOn(await sideFiles(), 'tail');
    expect((await parse()).map((entry) => entry.sessionId)).toEqual(['s-1']);
    expect(tail.mock.calls.map(([file]) => file)).toEqual([path.join(facetsDir(), 's-1.json')]);
  });

  it('skips a facet that does not parse, and reads no bytes of one outside the period', async () => {
    await writeFile(path.join(facetsDir(), 's-1.json'), facet('s-1'));
    await writeFile(path.join(facetsDir(), 'bad.json'), '{ not json');
    const old = path.join(facetsDir(), 's-old.json');
    await writeFile(old, facet('s-old'));
    await fs.utimes(old, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    const tail = vi.spyOn(await sideFiles(), 'tail');
    expect((await parse('7d')).map((entry) => entry.sessionId)).toEqual(['s-1']);
    expect(tail.mock.calls.map(([file]) => file)).not.toContain(old);
  });
});

describe('the stats cache status (cache-status route)', () => {
  const call = async () => {
    const { default: handler } = await import('@/pages/api/stats/cache-status');
    const res = { statusCode: 0, body: undefined as unknown, setHeader: vi.fn() };
    const api = res as unknown as NextApiResponse;
    Object.assign(api, {
      status: (code: number) => { res.statusCode = code; return api; },
      json: (body: unknown) => { res.body = body; return api; },
    });
    await handler({ method: 'GET', query: {} } as unknown as NextApiRequest, api);
    return res;
  };

  it('counts the main transcripts through the agent side, and reads its own cache file', async () => {
    await writeFile(path.join(projects(), 's-a.jsonl'), '{}\n');
    await writeFile(path.join(projects(), 'agent-x.jsonl'), '{}\n');
    const list = vi.spyOn(await sideFiles(), 'list');
    expect(await call()).toMatchObject({ statusCode: 200, body: { exists: false, fileCount: 1 } });
    expect(list.mock.calls.map(([dir]) => dir)).toContain(projects());
    await writeFile(path.join(mockHome.value, '.purplemux', 'stats', 'cache.json'), '{}');
    expect(await call()).toMatchObject({ statusCode: 200, body: { exists: true, fileCount: 1 } });
  });

  it('rejects a refused transcript listing, never a count of 0', async () => {
    await writeFile(path.join(projects(), 's-a.jsonl'), '{}\n');
    await failOn('list', path.dirname(projects()), 'EACCES');
    await expect(call()).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('the orphan cleanup of session stats (session-stats)', () => {
  const ORPHAN = '11111111-1111-4111-8111-111111111111';
  const LIVE = '22222222-2222-4222-8222-222222222222';
  const statsFile = (id: string) => path.join(statsDir(), `${id}.json`);

  beforeEach(async () => {
    await writeFile(statsFile(ORPHAN), '{}');
    await writeFile(statsFile(LIVE), '{}');
    await writeFile(path.join(projects(), `${LIVE}.jsonl`), '{}\n');
  });

  it('lists the transcripts through the agent side and removes the stats of a session with none', async () => {
    const list = vi.spyOn(await sideFiles(), 'list');
    const { cleanupOrphanSessionStats } = await import('@/lib/session-stats');
    await cleanupOrphanSessionStats();
    await expect(fs.access(statsFile(ORPHAN))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(statsFile(LIVE))).resolves.toBeUndefined();
    expect(list.mock.calls.map(([dir]) => dir)).toContain(projects());
  });

  it('a linked project folder counts when it leads to a folder', async () => {
    const real = path.join(mockHome.value, '.claude', 'projects-real');
    await fs.rename(projects(), real);
    await fs.symlink(real, projects());
    const { cleanupOrphanSessionStats } = await import('@/lib/session-stats');
    await cleanupOrphanSessionStats();
    await expect(fs.access(statsFile(LIVE))).resolves.toBeUndefined();
  });

  it('removes nothing when a project folder or its stat is refused', async () => {
    const { cleanupOrphanSessionStats } = await import('@/lib/session-stats');
    const list = await failOn('list', projects(), 'EACCES');
    await cleanupOrphanSessionStats();
    await expect(fs.access(statsFile(ORPHAN))).resolves.toBeUndefined();
    list.mockRestore();
    const real = path.join(mockHome.value, '.claude', 'projects-real');
    await fs.rename(projects(), real);
    await fs.symlink(real, projects());
    await failOn('stat', projects(), 'EACCES');
    await cleanupOrphanSessionStats();
    await expect(fs.access(statsFile(ORPHAN))).resolves.toBeUndefined();
    await expect(fs.access(statsFile(LIVE))).resolves.toBeUndefined();
  });
});

describe('the grok usage lists every grok home strictly (grok-usage)', () => {
  const grokHome = (ws: string) => path.join(workspaces(), ws, 'grok-home');

  it('an absent workspaces folder, or a workspace with no grok home, is none', async () => {
    await fs.mkdir(path.join(mockHome.value, '.grok'), { recursive: true });
    const { listGrokHomesOrFail } = await import('@/lib/grok-home');
    expect(await listGrokHomesOrFail()).toEqual([path.join(mockHome.value, '.grok')]);
    await fs.mkdir(path.join(workspaces(), 'ws-1'), { recursive: true });
    await fs.mkdir(grokHome('ws-2'), { recursive: true });
    expect(await listGrokHomesOrFail()).toEqual([path.join(mockHome.value, '.grok'), grokHome('ws-2')]);
  });

  it('a refused workspaces listing, or a refused stat of a grok home, rejects the usage, never no usage', async () => {
    await fs.mkdir(grokHome('ws-1'), { recursive: true });
    const { readGrokUsage } = await import('@/lib/stats/grok-usage');
    const list = await failOn('list', workspaces(), 'EACCES');
    await expect(readGrokUsage('all')).rejects.toMatchObject({ code: 'EACCES' });
    list.mockRestore();
    await failOn('stat', grokHome('ws-1'), 'EACCES');
    await expect(readGrokUsage('all')).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('a lookup keeps its own listing: a home it cannot list is one it does not search', async () => {
    await fs.mkdir(grokHome('ws-1'), { recursive: true });
    await failOn('list', workspaces(), 'EACCES');
    const { listGrokHomes } = await import('@/lib/grok-home');
    expect(await listGrokHomes()).toEqual([path.join(mockHome.value, '.grok')]);
  });
});
