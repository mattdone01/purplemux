import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';
import type { MissionControlStore } from '@/lib/mission-control-store';
import type { TMissionProducerEvent } from '@/types/mission-control';

// Token scoping, S6c: the reads that replace a timer's direct read of the server's files. A release check reads one
// answer's record; a flow board reads its workspace's spend index and session bindings; a metrics page reads a count.
// A token bound to one workspace reads that workspace only; a tab reads its own; the record carries no free text.

const mockHome = vi.hoisted(() => ({ value: '' }));
const holder = vi.hoisted(() => ({ store: null as MissionControlStore | null }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/mission-control-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mission-control-store')>()),
  getMissionControlStore: () => holder.store,
}));

interface IAnswer { status: number; body: Record<string, unknown>; headers: Record<string, unknown> }
type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const call = async (handler: THandler, url: string, token: string, query: Record<string, string> = {}): Promise<IAnswer> => {
  const answer: IAnswer = { status: 0, body: {}, headers: {} };
  const res = {
    headersSent: false,
    status(code: number) { answer.status = code; return res; },
    json(payload: Record<string, unknown>) { answer.body = payload; return res; },
    setHeader(name: string, value: unknown) { answer.headers[name] = value; return res; },
    end() { return res; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', url, query, headers: { 'x-pmux-token': token } } as unknown as NextApiRequest, res);
  return answer;
};

const binding = { tabId: 'tab-a', providerId: 'claude', sessionId: 'session-1', runtimeGeneration: 'launch-1' };

/** One run and one item in `workspaceId`, through the store's own events; `review` adds a human review. */
const seedItem = (store: MissionControlStore, workspaceId: string, itemId: string, review: boolean): void => {
  const base = { schemaVersion: 1 as const, workspaceId, runId: `run-${itemId}`, producerAt: 1 };
  const start: TMissionProducerEvent = { ...base, eventId: `e-start-${itemId}`, expectedRevision: 0, bindingGeneration: 0, type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
  store.applyEvents([start], new Map([[start.eventId, binding]]));
  const opened: TMissionProducerEvent = {
    ...base, eventId: `e-open-${itemId}`, expectedRevision: 0, bindingGeneration: 1, type: 'attention.opened',
    payload: {
      itemId, kind: 'question', title: `Move to ${'a'.repeat(40)}?`, context: 'The release.', storyIds: [],
      options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: null,
      blockingScope: 'story', canContinue: true, class: 'bookkeeping', defaultOptionId: 'yes',
      ...(review ? { humanReview: { humanNeed: 'approval', humanReason: 'Owner call.', handling: 'Checked.', reviewerTabId: binding.tabId } } : {}),
    },
  };
  store.applyEvents([opened], new Map([[opened.eventId, { resolvedIdentity: binding, configuredOrchestratorTabId: binding.tabId }]]));
};

/** An owner's answer row, as the web answer route writes it (its free text included), and the item's answer id. */
const seedAnswer = (file: string, answerId: string, itemId: string, workspaceId: string): void => {
  const db = new Database(file);
  try {
    db.prepare(`INSERT INTO answers (id, submission_id, request_hash, workspace_id, run_id, item_id, actor, request_json, created_at)
      VALUES (?, ?, 'h', ?, ?, ?, 'user', ?, 5)`).run(answerId, `sub-${answerId}`, workspaceId, `run-${itemId}`, itemId,
      JSON.stringify({ submissionId: `sub-${answerId}`, expectedRevision: 1, optionIds: ['yes'], text: 'my private note',
        actionCompleted: false, source: 'phone', appliedRevision: 2 }));
    db.prepare('UPDATE attention_items SET answer_id = ? WHERE id = ?').run(answerId, itemId);
    db.prepare(`INSERT INTO mission_item_changes (item_id, workspace_id, revision, changes_json, at) VALUES (?, ?, 3, '{}', 6)`).run(itemId, workspaceId);
  } finally {
    db.close();
  }
};

describe('the S6c reads', () => {
  let dbFile: string;
  let issue: typeof import('@/lib/service-token').issueServiceToken;

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    delete (globalThis as Record<string, unknown>).__ptSpendIndexer;
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-svc-s6c-'));
    await writeFixture(mockHome.value, [
      { id: 'ws-a', name: 'Alpha', tabs: [{ id: 'tab-a', name: 'worker A' }] },
      { id: 'ws-b', name: 'Beta', tabs: [{ id: 'tab-b', name: 'worker B' }] },
    ]);
    const { MissionControlStore: Store } = await import('@/lib/mission-control-store');
    dbFile = path.join(mockHome.value, 'mission.sqlite');
    holder.store = new Store(dbFile);
    seedItem(holder.store, 'ws-a', 'item-a', true);
    seedItem(holder.store, 'ws-b', 'item-b', true);
    seedAnswer(dbFile, 'ans-a', 'item-a', 'ws-a');
    seedAnswer(dbFile, 'ans-b', 'item-b', 'ws-b');
    ({ issueServiceToken: issue } = await import('@/lib/service-token'));
  });

  afterEach(async () => {
    await drainRouteLocks();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    delete (globalThis as Record<string, unknown>).__ptSpendIndexer;
    holder.store = null;
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  describe('issue', () => {
    it('refuses a workspace-bound route without --workspaces, and a malformed workspace', () => {
      expect(() => issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin' }))
        .toThrow('answer-record needs --workspaces ws-a,ws-b: the workspaces it reaches');
      expect(() => issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws a'] }))
        .toThrow(/is not 1\.\.64 of/);
      const { record } = issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws-a'] });
      expect(record.workspaces).toEqual(['ws-a']);
    });

    it('keeps the list across a restart; a stored entry with a bound route and no list reaches no workspace', async () => {
      issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws-a'] });
      const file = path.join(mockHome.value, '.purplemux', 'service-tokens.json');
      const stored = JSON.parse(await fs.readFile(file, 'utf-8'));
      stored.forged = { ...stored['v2-devpush'], name: 'forged' };
      delete stored.forged.workspaces;
      await fs.writeFile(file, JSON.stringify(stored));
      delete (globalThis as Record<string, unknown>).__ptServiceTokens;
      const { listServiceTokens, serviceReachesWorkspace } = await import('@/lib/service-token');
      const listed = Object.fromEntries(listServiceTokens().map((t) => [t.name, t]));
      expect(listed['v2-devpush'].workspaces).toEqual(['ws-a']);
      expect(serviceReachesWorkspace(listed['v2-devpush'], 'ws-a')).toBe(true);
      expect(serviceReachesWorkspace(listed.forged, 'ws-a')).toBe(false);
    });
  });

  describe('GET /api/cli/mission-control/answers/<id>/record', () => {
    const route = async () => (await import('@/pages/api/cli/mission-control/answers/[answerId]/record')).default;
    const url = (id: string) => `/api/cli/mission-control/answers/${id}/record`;

    it('serves a token bound to the answer\'s workspace the record, without the free text', async () => {
      const { token } = issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws-a'] });
      const got = await call(await route(), url('ans-a'), token, { answerId: 'ans-a' });
      expect(got).toMatchObject({ status: 200 });
      expect(got.body).toEqual({
        answerId: 'ans-a', workspaceId: 'ws-a', actor: 'user',
        request: { source: 'phone', optionIds: ['yes'], appliedRevision: 2 },
        itemId: 'item-a', itemAnswerId: 'ans-a',
        question: { title: `Move to ${'a'.repeat(40)}?`, context: 'The release.' },
        autoAnswers: 0, changeRevisions: [3],
      });
      expect(JSON.stringify(got.body)).not.toContain('my private note');
    });

    it('refuses another workspace\'s answer, and answers 404 for an unknown one', async () => {
      const { token } = issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws-a'] });
      expect((await call(await route(), url('ans-b'), token, { answerId: 'ans-b' })).status).toBe(403);
      expect(await call(await route(), url('nope'), token, { answerId: 'nope' })).toMatchObject({ status: 404, body: { code: 'not-found' } });
    });

    it('serves a tab its own workspace\'s record and refuses another', async () => {
      const { ensureTabToken } = await import('@/lib/tab-token');
      const tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a' }, 'pt-ws-a-pane-1-tab-a');
      expect((await call(await route(), url('ans-a'), tabToken, { answerId: 'ans-a' })).status).toBe(200);
      expect((await call(await route(), url('ans-b'), tabToken, { answerId: 'ans-b' })).status).toBe(403);
    });

    it('refuses a token without the route, naming the call', async () => {
      const { token } = issue({ name: 'fleet-use', routes: ['tabs'], createdBy: 'admin' });
      const got = await call(await route(), url('ans-a'), token, { answerId: 'ans-a' });
      expect(got.status).toBe(401);
      expect(String(got.headers['X-Pmux-Refusal'])).toContain('GET /api/cli/mission-control/answers/ans-a/record');
    });

    it('counts an auto-answer', async () => {
      const db = new Database(dbFile);
      db.prepare(`INSERT INTO mission_auto_answers (answer_id, item_id, workspace_id, rule, rule_version, applied_option_id, at, note)
        VALUES ('ans-a', 'item-a', 'ws-a', 'r', 1, 'yes', 7, '')`).run();
      db.close();
      const { token } = issue({ name: 'v2-devpush', routes: ['answer-record'], createdBy: 'admin', workspaces: ['ws-a'] });
      expect((await call(await route(), url('ans-a'), token, { answerId: 'ans-a' })).body.autoAnswers).toBe(1);
    });
  });

  describe('GET /api/cli/mission-control/human-review-count', () => {
    const route = async () => (await import('@/pages/api/cli/mission-control/human-review-count')).default;
    const url = '/api/cli/mission-control/human-review-count';

    it('counts every workspace or one for a service token, and refuses a tab a count of every workspace', async () => {
      const fleet = issue({ name: 'host-metrics', routes: ['human-review-count'], createdBy: 'admin' }).token;
      expect((await call(await route(), url, fleet, { since: '0' })).body).toEqual({ count: 2, since: 0, workspaceId: null });
      expect((await call(await route(), url, fleet, { since: String(Date.now() + 60_000) })).body.count).toBe(0);
      expect((await call(await route(), url, fleet, { since: '0', workspaceId: 'ws-a' })).body).toEqual({ count: 1, since: 0, workspaceId: 'ws-a' });
      const { ensureTabToken } = await import('@/lib/tab-token');
      const tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a' }, 'pt-ws-a-pane-1-tab-a');
      const refused = await call(await route(), url, tabToken, { since: '0' });
      expect(refused).toMatchObject({ status: 403 });
      expect(String(refused.body.error)).toContain('name workspaceId=ws-a');
      expect((await call(await route(), url, tabToken, { since: '0', workspaceId: 'ws-a' })).body.count).toBe(1);
    });

    it('needs since as epoch milliseconds', async () => {
      const fleet = issue({ name: 'host-metrics', routes: ['human-review-count'], createdBy: 'admin' }).token;
      expect((await call(await route(), url, fleet, { since: 'yesterday' })).status).toBe(400);
    });
  });

  describe('POST /api/cli/mission-control/events: the sign-in keeper\'s one write', () => {
    const route = async () => (await import('@/pages/api/cli/mission-control/events')).default;
    const post = async (token: string, workspaceId: string, events: unknown[]): Promise<IAnswer> => {
      const answer: IAnswer = { status: 0, body: {}, headers: {} };
      const res = {
        headersSent: false,
        status(code: number) { answer.status = code; return res; },
        json(payload: Record<string, unknown>) { answer.body = payload; return res; },
        setHeader(name: string, value: unknown) { answer.headers[name] = value; return res; },
        end() { return res; },
      } as unknown as NextApiResponse;
      await (await route())({ method: 'POST', url: `/api/cli/mission-control/events?workspaceId=${workspaceId}`, query: { workspaceId },
        headers: { 'x-pmux-token': token }, body: { events } } as unknown as NextApiRequest, res);
      return answer;
    };
    const opened = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
      schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-item-a', producerAt: 9, eventId: 'evt-aws-sso-keeper-opened-aws-login-h-s-9',
      expectedRevision: 0, bindingGeneration: 1, type: 'attention.opened',
      payload: { itemId: 'aws-login-h-s', kind: 'question', title: 'Sign in to the AWS session s?', context: 'An auth wait asks for it.',
        storyIds: [], options: [{ id: 'done', label: 'Signed in' }, { id: 'skip', label: 'Not now' }], recommendation: null,
        blockingScope: 'story', canContinue: true, class: 'bookkeeping', defaultOptionId: 'done', ...payload },
      ...over,
    });
    const itemIds = (workspaceId: string): string[] => {
      const db = new Database(dbFile, { readonly: true });
      try {
        return (db.prepare('SELECT id FROM attention_items WHERE workspace_id = ?').all(workspaceId) as Array<{ id: string }>).map((r) => r.id);
      } finally {
        db.close();
      }
    };
    const keeper = () => issue({ name: 'sso-keeper', routes: ['watches', 'mission-snapshot', 'sign-in-events'], createdBy: 'admin', workspaces: ['ws-a'] }).token;

    it('applies the keeper\'s own sign-in item event in its bound workspace', async () => {
      const got = await post(keeper(), 'ws-a', [opened()]);
      expect(got.status).toBe(200);
      expect(itemIds('ws-a')).toContain('aws-login-h-s');
    });

    it('refuses any other shape, naming what it measured, and writes nothing', async () => {
      const token = keeper();
      const cases: Array<[unknown[], string]> = [
        [[opened({ type: 'run.started' })], 'type "run.started" is not one of'],
        [[opened({ eventId: 'evt-other-1' })], 'eventId does not start evt-aws-sso-keeper-'],
        [[opened({}, { itemId: 'release-go' })], 'itemId "release-go" is not a sign-in item'],
        [[opened({ workspaceId: 'ws-b' })], 'workspaceId is not ws-a'],
        [[], 'events must be a non-empty array'],
      ];
      for (const [events, reason] of cases) {
        const got = await post(token, 'ws-a', events);
        expect(got.status).toBe(403);
        expect(String(got.body.error)).toContain(reason);
      }
      expect((await post(token, 'ws-b', [opened({ workspaceId: 'ws-b' })])).status).toBe(403);
      expect(itemIds('ws-a')).not.toContain('aws-login-h-s');
    });

    it('is a bound route: an unbound issue is refused, and a token without the route is refused at the catalogue', async () => {
      expect(() => issue({ name: 'sso-loose', routes: ['sign-in-events'], createdBy: 'admin' })).toThrow('sign-in-events needs --workspaces');
      const reader = issue({ name: 'snap-only', routes: ['mission-snapshot'], createdBy: 'admin' }).token;
      expect((await post(reader, 'ws-a', [opened()])).status).toBe(401);
    });
  });

  describe('GET /api/cli/quick-prompts', () => {
    const route = async () => (await import('@/pages/api/cli/quick-prompts')).default;
    const file = () => path.join(mockHome.value, '.purplemux', 'quick-prompts.json');
    const get = async (token: string, name: string) => call(await route(), '/api/cli/quick-prompts', token, { name });

    it('serves one saved prompt to a service token and the admin token, and refuses a tab', async () => {
      await fs.writeFile(file(), JSON.stringify({ custom: [
        { id: 'c1', name: 'Status', prompt: 'Report the status.', enabled: true },
        { id: 'c2', name: 'Old', prompt: 'x', enabled: false },
      ], disabledBuiltinIds: [], order: [] }));
      const { token } = issue({ name: 'status-push', routes: ['quick-prompt'], createdBy: 'admin' });
      expect(await get(token, 'Status')).toMatchObject({ status: 200, body: { name: 'Status', prompt: 'Report the status.', enabled: true } });
      expect((await get(token, 'Old')).body).toMatchObject({ enabled: false });
      expect(await get(token, 'Nope')).toMatchObject({ status: 404, body: { code: 'not-found' } });
      const admin = (await import('@/lib/cli-token')).getCliToken();
      expect((await get(admin, 'Status')).status).toBe(200);
      const { ensureTabToken } = await import('@/lib/tab-token');
      const tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a' }, 'pt-ws-a-pane-1-tab-a');
      expect((await get(tabToken, 'Status')).status).toBe(403);
    });

    it('answers 404 with no file and 503 for a file that does not read: never an empty answer', async () => {
      const { token } = issue({ name: 'status-push', routes: ['quick-prompt'], createdBy: 'admin' });
      expect(await get(token, 'Status')).toMatchObject({ status: 404, body: { code: 'not-found' } });
      await fs.writeFile(file(), '{not json');
      expect(await get(token, 'Status')).toMatchObject({ status: 503, body: { code: 'quick-prompts-unavailable' } });
      await fs.writeFile(file(), JSON.stringify([{ id: 'c1', name: 'Status', prompt: 'x', enabled: true }]));
      expect(await get(token, 'Status')).toMatchObject({ status: 503, body: { code: 'quick-prompts-unavailable' } });
      expect((await get(token, '')).status).toBe(400);
    });
  });

  describe('the flow board reads', () => {
    const indexFile = () => path.join(mockHome.value, '.purplemux', 'stats', 'spend-index.json');
    const bucket = (day: string, sessionId: string) => ({ day, model: 'm', sessionId, input: 1, output: 2, cacheRead: 3, cacheCreation: 4, cacheCreation5m: 0, cacheCreation1h: 0 });
    const entry = (workspaceId: string, buckets: unknown[]) => ({ kind: 'claude', workspaceId, sidechain: false, size: 1, mtimeMs: 1, ino: 1, offset: 1, recentIds: [], buckets });

    it('serves a bound token its workspace\'s spend buckets of one day, and refuses another workspace', async () => {
      await fs.mkdir(path.dirname(indexFile()), { recursive: true });
      await fs.writeFile(indexFile(), JSON.stringify({ version: 1, indexedThrough: null, files: {
        '/p/ws-a.jsonl': entry('ws-a', [bucket('2026-12-04', 's1'), bucket('2026-12-03', 's1')]),
        '/p/ws-b.jsonl': entry('ws-b', [bucket('2026-12-04', 's2')]),
      } }));
      const { token } = issue({ name: 'v2-flow-board', routes: ['spend-index', 'session-bindings'], createdBy: 'admin', workspaces: ['ws-a'] });
      const { default: route } = await import('@/pages/api/cli/workspaces/[workspaceId]/spend-index');
      const got = await call(route, '/api/cli/workspaces/ws-a/spend-index', token, { workspaceId: 'ws-a', day: '2026-12-04' });
      expect(got.status).toBe(200);
      expect(got.body.files).toEqual({ '/p/ws-a.jsonl': { sidechain: false, buckets: [
        { day: '2026-12-04', sessionId: 's1', model: 'm', input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }] } });
      expect((await call(route, '/api/cli/workspaces/ws-b/spend-index', token, { workspaceId: 'ws-b' })).status).toBe(403);
      expect((await call(route, '/api/cli/workspaces/ws-a/spend-index', token, { workspaceId: 'ws-a', day: '4 Dec' })).status).toBe(400);
    });

    it('answers 503 while the index cannot be read: absent, never empty', async () => {
      await fs.mkdir(indexFile(), { recursive: true }); // a directory where the file goes: unreadable
      const { token } = issue({ name: 'v2-flow-board', routes: ['spend-index'], createdBy: 'admin', workspaces: ['ws-a'] });
      const { default: route } = await import('@/pages/api/cli/workspaces/[workspaceId]/spend-index');
      expect(await call(route, '/api/cli/workspaces/ws-a/spend-index', token, { workspaceId: 'ws-a' }))
        .toMatchObject({ status: 503, body: { code: 'spend-index-unavailable' } });
    });

    it('serves a bound token its workspace\'s session bindings only, and 503 for a file that does not read', async () => {
      const file = path.join(mockHome.value, '.purplemux', 'session-tabs.json');
      const seen = { firstSeenAt: 1, lastSeenAt: Date.now() };
      await fs.writeFile(file, JSON.stringify({ version: 1, bindings: {
        'claude:s1': { workspaceId: 'ws-a', tabId: 'tab-a', ...seen },
        'claude:s2': { workspaceId: 'ws-b', tabId: 'tab-b', ...seen },
      } }));
      const { token } = issue({ name: 'v2-flow-board', routes: ['session-bindings'], createdBy: 'admin', workspaces: ['ws-a'] });
      const { default: route } = await import('@/pages/api/cli/workspaces/[workspaceId]/session-bindings');
      const got = await call(route, '/api/cli/workspaces/ws-a/session-bindings', token, { workspaceId: 'ws-a' });
      expect(got).toMatchObject({ status: 200, body: { workspaceId: 'ws-a', bindings: { 'claude:s1': { tabId: 'tab-a' } } } });
      expect(Object.keys(got.body.bindings as object)).toEqual(['claude:s1']);
      expect((await call(route, '/api/cli/workspaces/ws-b/session-bindings', token, { workspaceId: 'ws-b' })).status).toBe(403);
      await fs.writeFile(file, '{not json');
      expect(await call(route, '/api/cli/workspaces/ws-a/session-bindings', token, { workspaceId: 'ws-a' }))
        .toMatchObject({ status: 503, body: { code: 'session-bindings-unavailable' } });
    });

    it('narrows only the bound routes: a fleet route the same token holds stays fleet-wide', async () => {
      const { token } = issue({ name: 'v2-board', routes: ['board', 'session-bindings'], createdBy: 'admin', workspaces: ['ws-a'] });
      const { default: board } = await import('@/pages/api/cli/workspaces/[workspaceId]/board');
      const { default: bindings } = await import('@/pages/api/cli/workspaces/[workspaceId]/session-bindings');
      expect((await call(board, '/api/cli/workspaces/ws-b/board', token, { workspaceId: 'ws-b' })).status).toBe(200);
      expect((await call(bindings, '/api/cli/workspaces/ws-b/session-bindings', token, { workspaceId: 'ws-b' })).status).toBe(403);
    });
  });
});
