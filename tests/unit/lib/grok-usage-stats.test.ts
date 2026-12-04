import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseGrokContent } from '@/lib/session-parser-grok';

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => mockHome.value },
    homedir: () => mockHome.value,
  };
});

const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures');

const importFresh = async () => {
  vi.resetModules();
  return {
    usage: await import('@/lib/stats/grok-usage'),
    home: await import('@/lib/grok-home'),
  };
};

const seedFromFixture = async (grokHome: string, fixture: string, cwd: string, sessionId: string) => {
  const dir = path.join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId);
  await fs.mkdir(dir, { recursive: true });
  for (const file of ['updates.jsonl', 'summary.json', 'signals.json']) {
    await fs.copyFile(path.join(FIXTURES, fixture, file), path.join(dir, file));
  }
  return dir;
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-grok-usage-'));
  await fs.mkdir(path.join(mockHome.value, '.grok'), { recursive: true });
});

const PLAIN = '01a008c1-bb96-71d1-9769-b63ff478fd9f';
const TOOLS = '01a008c3-8e98-7220-a0d3-e0b36fa3aa99';

describe('readGrokTurnTotals', () => {
  it('sums the turn_completed usage the recorded session carries', async () => {
    const { usage } = await importFresh();
    const content = await fs.readFile(path.join(FIXTURES, 'grok-session', 'updates.jsonl'), 'utf-8');

    expect(usage.readGrokTurnTotals(content)).toMatchObject({
      inputTokens: 19427,
      outputTokens: 39,
      cacheReadTokens: 128,
      cacheCreationTokens: 0,
      costTicks: 66123200,
      model: 'grok-4.6-build',
    });
  });

  it('counts one user message per streamed run, not one per chunk', async () => {
    const { usage } = await importFresh();
    const content = await fs.readFile(path.join(FIXTURES, 'grok-session-tools', 'updates.jsonl'), 'utf-8');

    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toHaveLength(1);
  });

  const chunk = (kind: string, text: string, atMs: number) => JSON.stringify({
    timestamp: Math.floor(atMs / 1000),
    method: 'session/update',
    params: {
      sessionId: PLAIN,
      update: { sessionUpdate: kind, content: { type: 'text', text } },
      _meta: { agentTimestampMs: atMs },
    },
  });

  const userMessageCount = (content: string) =>
    parseGrokContent(content, PLAIN).filter((entry) => entry.type === 'user-message').length;

  it('counts a slow multi-chunk prompt as the one message the transcript shows', async () => {
    const { usage } = await importFresh();
    const content = [
      chunk('user_message_chunk', 'write the ', 1786853300000),
      chunk('user_message_chunk', 'migration', 1786853305000),
    ].join('\n');

    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toHaveLength(userMessageCount(content));
    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toHaveLength(1);
  });

  it('counts two prompts under a second apart as the two messages the transcript shows', async () => {
    const { usage } = await importFresh();
    const content = [
      chunk('user_message_chunk', 'first', 1786853300000),
      chunk('agent_message_chunk', 'on it', 1786853300100),
      chunk('user_message_chunk', 'second', 1786853300200),
    ].join('\n');

    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toHaveLength(userMessageCount(content));
    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toEqual([1786853300000, 1786853300200]);
  });

  it('does not count a run that carries no text', async () => {
    const { usage } = await importFresh();
    const content = chunk('user_message_chunk', '   ', 1786853300000);

    expect(usage.readGrokTurnTotals(content).userMessageTimestamps).toHaveLength(userMessageCount(content));
  });
});

describe('readGrokUsage', () => {
  it('reports real cost — grok Build bills a subscription but still records spend', async () => {
    const { usage } = await importFresh();
    await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);

    const summary = await usage.readGrokUsage('all');

    expect(summary.sessions).toHaveLength(1);
    expect(summary.sessions[0]).toMatchObject({
      sessionId: PLAIN,
      model: 'grok-4.6-build',
      inputTokens: 19427,
      outputTokens: 39,
      cacheReadTokens: 128,
      messageCount: 1,
    });
    expect(summary.sessions[0].cost).toBeCloseTo(0.00661232, 8);
  });

  it('walks every grok home, so a workspace tab is counted exactly once', async () => {
    const { usage, home } = await importFresh();
    await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    const wsHome = await home.ensureWorkspaceGrokHome('ws-usage');
    await seedFromFixture(wsHome, 'grok-session-tools', '/repo', TOOLS);

    const summary = await usage.readGrokUsage('all');

    expect(summary.sessions.map((session) => session.sessionId).sort()).toEqual([PLAIN, TOOLS].sort());
    expect(summary.messageTimestamps).toHaveLength(2);
  });

  it('returns nothing when no grok session has been recorded', async () => {
    const { usage } = await importFresh();
    expect(await usage.readGrokUsage('all')).toEqual({ sessions: [], messageTimestamps: [] });
  });

  it('drops a session whose creation date falls outside the requested period', async () => {
    const { usage } = await importFresh();
    const dir = await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    const summary = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf-8'));
    summary.created_at = '2020-01-01T00:00:00Z';
    await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary));

    expect((await usage.readGrokUsage('today')).sessions).toEqual([]);
    expect((await usage.readGrokUsage('all')).sessions).toHaveLength(1);
  });
});

describe('readGrokUsage through the agent side (S5b2-2c)', () => {
  const outside = async (name: string, text: string) => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-grok-outside-')), name);
    await fs.writeFile(file, text);
    return file;
  };

  it('rejects when a transcript is refused (a link out of the root): never a zero spend', async () => {
    const { usage } = await importFresh();
    const dir = await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    const real = await fs.readFile(path.join(dir, 'updates.jsonl'), 'utf-8');
    await fs.rm(path.join(dir, 'updates.jsonl'));
    await fs.symlink(await outside('updates.jsonl', real), path.join(dir, 'updates.jsonl'));

    await expect(usage.readGrokUsage('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', unreadable: 1 });
  });

  it('rejects when a summary is refused, and reads a malformed summary as absent', async () => {
    const { usage } = await importFresh();
    const dir = await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    await fs.writeFile(path.join(dir, 'summary.json'), '{ not json');
    expect((await usage.readGrokUsage('all')).sessions).toHaveLength(1);

    await fs.rm(path.join(dir, 'summary.json'));
    await fs.symlink(await outside('summary.json', '{}'), path.join(dir, 'summary.json'));
    await expect(usage.readGrokUsage('all')).rejects.toMatchObject({ name: 'TranscriptsUnreadableError' });
  });

  it('drops a session whose transcript is gone after the listing', async () => {
    const { usage } = await importFresh();
    const dir = await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    const files = (await import('@/lib/agent-side')).agentSide().files;
    const realTail = files.tail.bind(files);
    const spy = vi.spyOn(files, 'tail').mockImplementation(async (target, request) => {
      if (target === path.join(dir, 'updates.jsonl')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return realTail(target, request);
    });
    try {
      expect(await usage.readGrokUsage('all')).toEqual({ sessions: [], messageTimestamps: [] });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the grok session store through the agent side (S5b2-2c)', () => {
  const importStore = async () => {
    vi.resetModules();
    return import('@/lib/providers/grok/session-store');
  };

  it('reads a summary: null when absent, rejects when refused', async () => {
    const store = await importStore();
    const dir = await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    expect((await store.readGrokSummary(dir))?.sessionId).toBeTruthy();
    await fs.rm(path.join(dir, 'summary.json'));
    expect(await store.readGrokSummary(dir)).toBeNull();
    const target = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-grok-summary-')), 'summary.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, path.join(dir, 'summary.json'));
    await expect(store.readGrokSummary(dir)).rejects.toMatchObject({ code: 'path-outside-root' });
  });

  it('lists through the agent side: an absent root lists none, a refused listing rejects', async () => {
    const store = await importStore();
    expect(await store.listAllGrokSessions()).toEqual([]);
    await seedFromFixture(path.join(mockHome.value, '.grok'), 'grok-session', '/repo', PLAIN);
    expect((await store.listAllGrokSessions()).map((ref) => ref.sessionId)).toEqual([PLAIN]);

    const files = (await import('@/lib/agent-side')).agentSide().files;
    const spy = vi.spyOn(files, 'list').mockRejectedValue(Object.assign(new Error('down'), { code: 'ENOAGENTSIDE' }));
    try {
      await expect(store.listAllGrokSessions()).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    } finally {
      spy.mockRestore();
    }
  });

  it('takes an unreadable cwd marker as an unknown cwd, never the group name', async () => {
    const store = await importStore();
    const groupDir = path.join(mockHome.value, '.grok', 'sessions', 'slug-1234');
    await fs.mkdir(groupDir, { recursive: true });
    const target = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-grok-cwd-')), '.cwd');
    await fs.writeFile(target, '/elsewhere\n');
    await fs.symlink(target, path.join(groupDir, '.cwd'));
    expect(await store.readGrokGroupCwd(groupDir)).toBeNull();
    await fs.rm(path.join(groupDir, '.cwd'));
    await fs.writeFile(path.join(groupDir, '.cwd'), '/repo/real\n');
    expect(await store.readGrokGroupCwd(groupDir)).toBe('/repo/real');
  });
});
