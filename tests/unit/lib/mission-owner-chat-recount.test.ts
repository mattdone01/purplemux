import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEnqueueRequest } from '@/lib/inbox-store';
import type { MissionControlStore } from '@/lib/mission-control-store';
import type { MissionReceiptWatchdog } from '@/lib/mission-receipt-watchdog';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IInboxItem } from '@/types/inbox';

// mc-receipts R2c: the two owner-chat lines (orphaned, workspace-deleted) read their count again when they are typed.
// A line queued for a busy or unheld owner-chat holder used to reach the holder after close-deleted had closed every
// item of its workspace. Real stores, one watchdog per process; every row here is invented.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => ({
  createSession: vi.fn(async () => {}),
  assertLocalSessionsKnown: vi.fn(async () => {}),
  hasSession: vi.fn(async () => true),
  killSession: vi.fn(async () => ({ reaper: 'linux', envMarker: 'present', killed: [], survivors: [] })),
  assertRemoteHostsAnswer: vi.fn(async () => {}),
  listSessions: vi.fn(async (): Promise<string[]> => []),
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  sendKeys: vi.fn(async () => {}),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/providers/claude', () => ({ claudeProvider: {} }));

const g = globalThis as Record<string, unknown>;
const held: TRoleResolution = {
  role: 'owner-chat', status: 'held', holder: { workspaceId: 'ws-oc', workspaceName: 'Owner chat', tabId: 'tab-oc', tabName: 'Owner', live: true }, source: 'test',
};
const unheld: TRoleResolution = { role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'invented: no holder yet', source: 'test', workspaceId: null };
const scrumMaster: TRoleResolution = {
  role: 'scrum-master', status: 'held', holder: { workspaceId: 'ws-sm', workspaceName: 'Scrum Master', tabId: 'tab-sm', tabName: 'SM', live: true }, source: 'test',
};

let mc: MissionControlStore;
let queued: IInboxItem[];
let ownerChat: TRoleResolution;
let listing: 'strict' | 'unknown';

beforeEach(async () => {
  vi.resetModules();
  delete g.__ptMissionControlStore;
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-recount-'));
  mc = (await import('@/lib/mission-control-store')).getMissionControlStore();
  queued = [];
  ownerChat = held;
  listing = 'strict';
});

afterEach(async () => {
  mc.close();
  delete g.__ptMissionControlStore;
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

const identity = { tabId: 'tab-orch', providerId: 'claude' as const, sessionId: 's-1', runtimeGeneration: 'l-1' };

/** A workspace with a run and one item per id; each item holds one owner answer (no receipt) unless `answered` is false. */
const seedWorkspace = async (name: string, itemIds: string[], answered = true): Promise<string> => {
  const workspaces = await import('@/lib/workspace-store');
  const dir = path.join(mockHome.value, `proj-${name}`);
  await fs.mkdir(dir);
  const ws = await workspaces.createWorkspace(dir, name);
  const env = (eventId: string, expectedRevision: number, bindingGeneration = 1) =>
    ({ eventId, schemaVersion: 1 as const, workspaceId: ws.id, runId: `run-${name}`, expectedRevision, producerAt: Date.now(), bindingGeneration });
  mc.applyEvents([{ ...env(`ev-start-${name}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: 'tab-orch' } }], new Map([[`ev-start-${name}`, identity]]));
  for (const itemId of itemIds) {
    mc.applyEvents([{
      ...env(`ev-open-${itemId}`, 0), type: 'attention.opened',
      payload: {
        itemId, kind: 'question', title: `Invented ${itemId}`, context: 'Invented.', storyIds: [],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
        humanReview: { humanNeed: 'decision', humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: 'tab-orch' },
      },
    }], new Map([[`ev-open-${itemId}`, { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-orch' }]]));
    if (answered) mc.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false }, 'user');
  }
  return ws.id;
};

/** A workspace deleted with no dialog confirmation: its answers read orphaned and its items stay open (design §8). */
const implicitlyDeleted = async (name: string, itemIds: string[]): Promise<string> => {
  const wsId = await seedWorkspace(name, itemIds);
  const workspaces = await import('@/lib/workspace-store');
  expect(await workspaces.deleteWorkspace(wsId)).toBe(true);
  return wsId;
};

/** One watchdog, as one server process makes it; its enqueue keeps each line as the inbox would. */
const newWatchdog = async (): Promise<MissionReceiptWatchdog> => {
  const { MissionReceiptWatchdog: Watchdog } = await import('@/lib/mission-receipt-watchdog');
  const { readWorkspaceIdsStrict } = await import('@/lib/workspace-store');
  const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
  const { renderInboxLine } = await import('@/lib/inbox-templates');
  return new Watchdog({
    now: () => Date.now(),
    store: () => mc,
    switches: async () => ({ enabled: true, phoneFallback: true }),
    receivers: async () => ({
      listed: listing === 'strict' ? new Set(await readWorkspaceIdsStrict()) : null, orchestratorOf: () => null, isLive: () => false,
    }),
    role: async (role) => (role === 'owner-chat' ? ownerChat : scrumMaster),
    enqueue: async (request: IEnqueueRequest<'mission'>) => {
      const item = {
        id: `i-${queued.length + 1}`, kind: 'mission', targetWorkspaceId: request.targetWorkspaceId, targetTabId: request.targetTabId,
        dedupeKey: request.dedupeKey, line: renderInboxLine('mission', request.fields).line, state: 'queued',
      } as IInboxItem;
      queued.push(item);
      return { item, created: true };
    },
    inboxItems: async () => queued,
    push: async () => {},
    workspaceName: async () => null,
    deletions: readWorkspaceDeletionsStrict,
    setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => {},
  });
};

const orphanedLines = (): IInboxItem[] => queued.filter((item) => item.dedupeKey.startsWith('mission:orphaned:'));

const closeByRecord = (workspaceId: string, itemIds?: string[]): void => {
  mc.closeDeletedWorkspace({
    workspaceId, name: 'Invented', closedAs: 'record', record: 'Invented record: closed by the owner-chat holder',
    closer: { tabId: 'tab-oc', identity: 'owner-chat' }, itemIds: itemIds ?? null, at: Date.now(),
  });
};

const stepOutcome = (key: string): { outcome: string; reason: string | null } | undefined => {
  const raw = new Database(path.join(mockHome.value, '.purplemux', 'mission-control.sqlite'), { readonly: true });
  const row = raw.prepare('SELECT outcome, reason FROM mission_receipt_steps WHERE key = ?').get(key) as { outcome: string; reason: string | null } | undefined;
  raw.close();
  return row;
};

describe('the orphaned line reads its count when it is typed (R2c)', () => {
  it('types nothing when close-deleted closed every item after the line was queued, and records why', async () => {
    const wsId = await implicitlyDeleted('Invented-Closed', ['clo-1', 'clo-2']);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    expect(orphanedLines()).toHaveLength(1);
    expect(orphanedLines()[0].line).toContain('holds 2 open owner answers (2 with no receipt)');

    closeByRecord(wsId);
    expect(await watchdog.preflight(orphanedLines()[0])).toEqual({ ok: false, reason: 'mission-count-zero' });
    expect(stepOutcome(`w:${wsId}:orphaned`)).toEqual({ outcome: 'dropped:count-zero', reason: 'recount-at-paste' });
  });

  it('types the count of now when some items were closed after the line was queued', async () => {
    const wsId = await implicitlyDeleted('Invented-Fell', ['fel-1', 'fel-2', 'fel-3']);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    const line = orphanedLines()[0];
    expect(line.line).toContain('holds 3 open owner answers');
    const answerOf = (itemId: string): string => mc.attentionItem(itemId)?.answerId as string;
    const named = ['fel-1', 'fel-2', 'fel-3'].find((itemId) => line.line.includes(answerOf(itemId))) as string;
    expect(named).toBeDefined();

    // Close the item the queued line names and one other, so that the line must name the one left.
    const left = named === 'fel-3' ? 'fel-1' : 'fel-3';
    closeByRecord(wsId, ['fel-1', 'fel-2', 'fel-3'].filter((itemId) => itemId !== left));
    const verdict = await watchdog.preflight(line);
    expect(verdict).toEqual({ ok: true, line: expect.stringContaining(`workspace ${wsId} is gone and holds 1 open owner answer (1 with no receipt)`) });
    const typed = verdict.ok ? verdict.line ?? '' : '';
    expect(typed).not.toContain(answerOf(named));
    expect(typed).toContain(answerOf(left));
    expect(stepOutcome(`w:${wsId}:orphaned`)?.outcome).toBe(`queued:${line.id}`);
  });

  it('types the queued line unchanged when its count still holds', async () => {
    await implicitlyDeleted('Invented-Same', ['sam-1']);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    expect(await watchdog.preflight(orphanedLines()[0])).toEqual({ ok: true });
  });

  it('a step that waited for an unheld role and fires later reads the count of its paste, not of its pass', async () => {
    const wsId = await implicitlyDeleted('Invented-Waited', ['wai-1', 'wai-2']);
    ownerChat = unheld;
    const watchdog = await newWatchdog();
    await watchdog.tick();
    expect(orphanedLines()).toEqual([]);
    expect(stepOutcome(`w:${wsId}:orphaned`)?.outcome).toBe('skipped:owner-chat-unheld');

    ownerChat = held;
    await watchdog.tick();
    expect(orphanedLines()).toHaveLength(1);
    closeByRecord(wsId, ['wai-1']);
    expect(await watchdog.preflight(orphanedLines()[0])).toEqual({ ok: true, line: expect.stringContaining('holds 1 open owner answer (1 with no receipt)') });
    closeByRecord(wsId);
    expect(await watchdog.preflight(orphanedLines()[0])).toEqual({ ok: false, reason: 'mission-count-zero' });
  });

  it('a waiting step whose workspace was closed before the role was held types nothing at all', async () => {
    const wsId = await implicitlyDeleted('Invented-Early', ['ear-1']);
    ownerChat = unheld;
    const watchdog = await newWatchdog();
    await watchdog.tick();
    closeByRecord(wsId);
    ownerChat = held;
    await watchdog.tick();
    expect(orphanedLines()).toEqual([]);
  });

  it('a replay types nothing new: a later pass, a second paste and a new process after a restart', async () => {
    const wsId = await implicitlyDeleted('Invented-Replay', ['rep-1']);
    const first = await newWatchdog();
    await first.tick();
    const line = orphanedLines()[0];
    closeByRecord(wsId);
    expect(await first.preflight(line)).toEqual({ ok: false, reason: 'mission-count-zero' });
    await first.tick();
    expect(await first.preflight(line)).toEqual({ ok: false, reason: 'mission-count-zero' });

    const restarted = await newWatchdog();
    await restarted.tick();
    expect(orphanedLines()).toEqual([line]);
    expect(await restarted.preflight(line)).toEqual({ ok: false, reason: 'mission-count-zero' });
    expect(stepOutcome(`w:${wsId}:orphaned`)?.outcome).toBe('dropped:count-zero');
  });

  it('a step left pending by a process that stopped mid-step reads uncertain, and its queued line still recounts', async () => {
    const wsId = await implicitlyDeleted('Invented-Crash', ['cra-1']);
    const first = await newWatchdog();
    await first.tick();
    const line = orphanedLines()[0];
    // The process stopped after the enqueue and before the outcome: the row reads pending.
    const raw = new Database(path.join(mockHome.value, '.purplemux', 'mission-control.sqlite'));
    raw.prepare(`UPDATE mission_receipt_steps SET outcome='pending' WHERE key=?`).run(`w:${wsId}:orphaned`);
    raw.close();
    closeByRecord(wsId);

    const restarted = await newWatchdog();
    await restarted.tick();
    expect(stepOutcome(`w:${wsId}:orphaned`)?.outcome).toBe('uncertain');
    expect(orphanedLines()).toEqual([line]);
    expect(await restarted.preflight(line)).toEqual({ ok: false, reason: 'mission-count-zero' });
    expect(stepOutcome(`w:${wsId}:orphaned`)?.outcome).toBe('dropped:count-zero');
  });

  it('a workspace listing that cannot be read leaves the line queued for the next attempt', async () => {
    await implicitlyDeleted('Invented-Unknown', ['unk-1']);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    listing = 'unknown';
    expect(await watchdog.preflight(orphanedLines()[0])).toEqual({ ok: false, reason: 'mission-listing-unknown', retry: true });
  });
});

describe('the workspace-deleted line reads its count when it is typed (R2c)', () => {
  it('a confirmed delete whose counts still hold types its line unchanged', async () => {
    const wsId = await seedWorkspace('Invented-Confirmed', ['con-1']);
    const workspaces = await import('@/lib/workspace-store');
    vi.spyOn(mc, 'closeDeletedWorkspace').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    expect(await workspaces.deleteWorkspace(wsId, { closeMissionWork: true })).toBe(true);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    const line = queued.find((item) => item.dedupeKey === `mission:ws-deleted:${wsId}`) as IInboxItem;
    expect(line.line).toContain('0 open questions and 1 owner answer with no receipt were closed');
    expect(await watchdog.preflight(line)).toEqual({ ok: true });
  });

  it('a delete that closed only open questions (no owner answer) is typed, not dropped (R2c r1)', async () => {
    const wsId = await seedWorkspace('Invented-Questions', ['que-1'], false);
    const workspaces = await import('@/lib/workspace-store');
    vi.spyOn(mc, 'closeDeletedWorkspace').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    expect(await workspaces.deleteWorkspace(wsId, { closeMissionWork: true })).toBe(true);
    const watchdog = await newWatchdog();
    await watchdog.tick();
    const line = queued.find((item) => item.dedupeKey === `mission:ws-deleted:${wsId}`) as IInboxItem;
    expect(line.line).toContain('1 open question and 0 owner answers with no receipt were closed');
    expect(await watchdog.preflight(line)).toEqual({ ok: true });
    expect(stepOutcome(`w:${wsId}:deleted`)?.outcome).toBe(`queued:${line.id}`);
  });

  it('a delete line whose workspace shows nothing the delete closed types nothing', async () => {
    const { renderInboxLine } = await import('@/lib/inbox-templates');
    const watchdog = await newWatchdog();
    const fields = { event: 'workspace-deleted' as const, recordId: 'wsdel-0123456789abcdef0123456789abcdef', workspaceId: 'ws-invented', openQuestions: 1, answersNoReceipt: 0 };
    const line = {
      id: 'i-9', kind: 'mission', targetWorkspaceId: 'ws-oc', targetTabId: 'tab-oc', dedupeKey: 'mission:ws-deleted:ws-invented',
      line: renderInboxLine('mission', fields).line, state: 'queued',
    } as IInboxItem;
    expect(await watchdog.preflight(line)).toEqual({ ok: false, reason: 'mission-count-zero' });
  });
});
