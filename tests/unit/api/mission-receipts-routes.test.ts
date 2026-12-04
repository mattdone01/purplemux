import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';
import type { IMissionBinding, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';

// mc-receipts R1, review r1 finding 1: who the receiver is, on the routes themselves. The caller and the bound tab's
// liveness are stood in for; the store is real, so a stamp is a mark row, not a mocked call.

const live = vi.hoisted(() => ({ store: null as unknown }));
const callers = vi.hoisted(() => ({ next: null as unknown }));
const liveness = vi.hoisted(() => ({ resolve: vi.fn() }));
const scrum = vi.hoisted(() => ({ snapshot: vi.fn() }));

vi.mock('@/lib/mission-control-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mission-control-store')>();
  return { ...actual, getMissionControlStore: () => live.store };
});
vi.mock('@/lib/caller', () => ({ resolveCaller: vi.fn(async () => callers.next) }));
vi.mock('@/lib/cli-utils', () => ({ canAccessWorkspace: vi.fn(async () => true) }));
vi.mock('@/lib/mission-control-runtime', () => ({ observeMissionTarget: liveness.resolve }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: vi.fn(async (id: string) => ({ id, name: id, orchestration: { enabled: true, orchestratorTabId: 'tab-orch' } })),
  getWorkspaces: vi.fn(async () => ({ workspaces: [{ id: 'ws-a', name: 'Payments' }, { id: 'ws-b', name: 'Treasury' }] })),
}));
vi.mock('@/lib/scrum-master-access', () => ({ scrumMasterSnapshot: scrum.snapshot }));
vi.mock('@/lib/mission-question-config', () => ({ readQuestionMinVersion: vi.fn(async () => 1) }));
vi.mock('@/lib/attention-alerts', () => ({ alertOpenedAttention: vi.fn(async () => []) }));
vi.mock('@/lib/curator-service', () => ({ curatorOnMissionEvents: vi.fn() }));

import { MissionControlStore } from '@/lib/mission-control-store';

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const BOUND = 'tab-bound';
const binding: IMissionBinding = { tabId: BOUND, providerId: 'claude', sessionId: 'session-1', generation: 1, runtimeGeneration: 'launch-1' };
const identity = { tabId: BOUND, providerId: 'claude', sessionId: 'session-1', runtimeGeneration: 'launch-1' };
const question: IMissionQuestion = {
  kind: 'question', title: 'Choose a rollout', context: 'One rollout.', storyIds: [],
  options: [{ id: 'gradual', label: 'Gradual' }, { id: 'direct', label: 'Direct' }],
  recommendation: 'gradual', blockingScope: 'story', canContinue: true,
};
const humanReview = { humanNeed: 'decision' as const, humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: BOUND };

const tab = (tabId: string | null, workspaceId: string | null = 'ws-a'): ICaller => ({
  scope: { type: 'workspace', workspaceId } as unknown as ICaller['scope'],
  workspaceId, tabId, tabName: tabId, verified: tabId !== null, identity: tabId === null ? 'none' : 'launch', admin: false,
});
const ADMIN: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };

let directory = '';
let file = '';
let store: MissionControlStore;
let answerId = '';

const envelope = (eventId: string, expectedRevision: number, bindingGeneration = 1) => ({
  eventId, schemaVersion: 1 as const, workspaceId: 'ws-a', runId: 'run-a', expectedRevision, producerAt: T0, bindingGeneration,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-receipt-routes-'));
  file = path.join(directory, 'mission.sqlite');
  store = new MissionControlStore(file);
  live.store = store;
  const start: TMissionProducerEvent = { ...envelope('ev-start', 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
  store.applyEvents([start], new Map([[start.eventId, identity]]));
  const open: TMissionProducerEvent = { ...envelope('ev-open', 0), type: 'attention.opened', payload: { itemId: 'item-a', ...question, humanReview } };
  store.applyEvents([open], new Map([[open.eventId, { resolvedIdentity: identity, configuredOrchestratorTabId: BOUND }]]));
  answerId = store.submitAnswer('item-a', { submissionId: 'sub-a', expectedRevision: 1, optionIds: ['gradual'], text: '', actionCompleted: false }, 'user').answer.id;
  liveness.resolve.mockReset();
  liveness.resolve.mockResolvedValue({ state: 'live', identity });
  scrum.snapshot.mockReset();
  scrum.snapshot.mockResolvedValue(null);
});

afterEach(() => {
  store.close();
  vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const call = async (route: 'answers' | 'receipts', caller: ICaller | null, query: Record<string, string>) => {
  callers.next = caller;
  const handler = route === 'answers'
    ? (await import('@/pages/api/cli/mission-control/answers')).default
    : (await import('@/pages/api/cli/mission-control/receipts')).default;
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query, headers: {} } as unknown as NextApiRequest, res);
  return state;
};

const readMarks = (): string[] => {
  const raw = new Database(file, { readonly: true });
  const rows = raw.prepare("SELECT event_id FROM mission_answer_marks WHERE kind = 'read'").all() as Array<{ event_id: string }>;
  raw.close();
  return rows.map((row) => row.event_id);
};

describe('GET /api/cli/mission-control/answers: who stamps received (design §3)', () => {
  it('the bound tab stamps its first read, once', async () => {
    const first = await call('answers', tab(BOUND), { workspaceId: 'ws-a' });
    expect(first.status).toBe(200);
    expect((first.body as { readStamped: string[] }).readStamped).toEqual([answerId]);
    expect(readMarks()).toEqual([`read:${answerId}:${BOUND}`]);
    const second = await call('answers', tab(BOUND), { workspaceId: 'ws-a' });
    expect((second.body as { readStamped: string[] }).readStamped).toEqual([]);
    expect(readMarks()).toHaveLength(1);
  });

  it.each([
    ['a worker tab', tab('tab-worker')],
    ['the admin token', ADMIN],
    // resolveCaller never gives the admin token a tab; the route refuses it a stamp even if one did.
    ['the admin token with the bound tab named', { ...ADMIN, tabId: BOUND, workspaceId: 'ws-a' }],
    ['a workspace token with no tab', tab(null)],
    ['the bound tab id on a token of another workspace', tab(BOUND, 'ws-b')],
  ])('%s stamps nothing', async (_name, caller) => {
    const result = await call('answers', caller, { workspaceId: 'ws-a' });
    expect(result.status).toBe(200);
    expect((result.body as { answers: unknown[]; readStamped: string[] }).answers).toHaveLength(1);
    expect((result.body as { readStamped: string[] }).readStamped).toEqual([]);
    expect(readMarks()).toEqual([]);
  });

  it('the orchestrator stamps nothing while the bound tab is live', async () => {
    const result = await call('answers', tab('tab-orch'), { workspaceId: 'ws-a' });
    expect(liveness.resolve).toHaveBeenCalledWith('ws-a', BOUND);
    expect((result.body as { readStamped: string[] }).readStamped).toEqual([]);
    expect(readMarks()).toEqual([]);
  });

  it('the orchestrator stamps when the bound tab is not live', async () => {
    liveness.resolve.mockResolvedValue({ state: 'not-live' });
    const result = await call('answers', tab('tab-orch'), { workspaceId: 'ws-a' });
    expect((result.body as { readStamped: string[] }).readStamped).toEqual([answerId]);
    expect(readMarks()).toEqual([`read:${answerId}:tab-orch`]);
  });

  it('a liveness check that throws counts as live: the orchestrator stamps nothing, and the read answers', async () => {
    liveness.resolve.mockRejectedValue(new Error('tmux gone'));
    const result = await call('answers', tab('tab-orch'), { workspaceId: 'ws-a' });
    expect(result.status).toBe(200);
    expect((result.body as { readStamped: string[] }).readStamped).toEqual([]);
    expect(readMarks()).toEqual([]);
  });

  it('a bound tab whose processes could not be read counts as live: the orchestrator stamps nothing (#200 r1 (1))', async () => {
    liveness.resolve.mockResolvedValue({ state: 'unknown', reason: 'the processes of the agent\'s pane could not be read' });
    const result = await call('answers', tab('tab-orch'), { workspaceId: 'ws-a' });
    expect(result.status).toBe(200);
    expect((result.body as { readStamped: string[] }).readStamped).toEqual([]);
    expect(readMarks()).toEqual([]);
  });

  it('a worker\'s read never asks the bound tab\'s liveness', async () => {
    await call('answers', tab('tab-worker'), { workspaceId: 'ws-a' });
    expect(liveness.resolve).not.toHaveBeenCalled();
  });
});

describe('GET /api/cli/mission-control/receipts?fleet=1: admin or the selected Scrum Master only', () => {
  it('the admin token reads every workspace', async () => {
    const result = await call('receipts', ADMIN, { fleet: '1', day: '2026-12-04' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ day: '2026-12-04', total: { ownerAnswers: 1 } });
  });

  it('the selected Scrum Master reads the workspaces of its selection only', async () => {
    scrum.snapshot.mockResolvedValue({ selection: { workspaceIds: ['ws-b'] } });
    const result = await call('receipts', tab('tab-sm', 'ws-sm'), { fleet: '1', day: '2026-12-04' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ workspaces: [], total: { ownerAnswers: 0 } });
    scrum.snapshot.mockResolvedValue({ selection: { workspaceIds: ['ws-a'] } });
    const inside = await call('receipts', tab('tab-sm', 'ws-sm'), { fleet: '1', day: '2026-12-04' });
    expect(inside.body).toMatchObject({ workspaces: [{ workspaceId: 'ws-a', workspaceName: 'Payments' }], total: { ownerAnswers: 1 } });
  });

  it.each([
    ['a workspace tab that is not the selected Scrum Master', tab('tab-orch')],
    ['a workspace token with no tab', tab(null)],
  ])('%s is refused 403 and told the way it may read', async (_name, caller) => {
    const result = await call('receipts', caller, { fleet: '1', day: '2026-12-04' });
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).toContain('needs the admin token or the selected Scrum Master');
  });

  it('no token is refused 401', async () => {
    const result = await call('receipts', null, { fleet: '1' });
    expect(result.status).toBe(401);
  });
});
