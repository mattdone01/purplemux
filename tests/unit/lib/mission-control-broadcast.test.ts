import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  broadcastMissionUpdate,
  invalidateMissionSnapshotCache,
  ownerSnapshotEtag,
  readCachedOwnerSnapshot,
  readCachedWorkspaceViews,
  resetMissionSnapshotCacheForTests,
} from '@/lib/mission-control-broadcast';
import type { IMissionSnapshot, IMissionWorkspaceView } from '@/types/mission-control';

const workspaceView = (observedAt: number, activity: IMissionWorkspaceView['activity'] = 'active'): IMissionWorkspaceView => ({
  workspaceId: 'ws-1',
  name: 'Payments',
  orphaned: false,
  activity,
  agents: [],
  runIds: [],
  openItems: 1,
  awaitingAcknowledgement: 0,
  lastActivityAt: 1_000,
  lastProgressAt: 1_000,
  stale: false,
  evidence: { source: 'harness', sourceId: 'workspace:ws-1', observedAt, confidence: 'confirmed' },
});

const snapshot = (over: Partial<IMissionSnapshot> = {}): IMissionSnapshot => ({
  schemaVersion: 1,
  cursor: 10,
  generatedAt: 5_000,
  workspaces: [workspaceView(5_000)],
  runs: [],
  items: [],
  answers: [],
  deliveries: [],
  recentEvents: [],
  bootstrap: null,
  unreadReplyItems: 0,
  ...over,
});

describe('Mission Control snapshot broadcast and caching', () => {
  beforeEach(() => {
    resetMissionSnapshotCacheForTests();
    delete (globalThis as unknown as { __ptStatusManager?: unknown }).__ptStatusManager;
  });

  afterEach(() => {
    resetMissionSnapshotCacheForTests();
    delete (globalThis as unknown as { __ptStatusManager?: unknown }).__ptStatusManager;
  });

  it('keeps the owner snapshot ETag stable across pure clock ticks and busts it on state changes', () => {
    const first = ownerSnapshotEtag(snapshot({ generatedAt: 5_000, workspaces: [workspaceView(5_000)] }));
    const clockTick = ownerSnapshotEtag(snapshot({ generatedAt: 9_000, workspaces: [workspaceView(9_000)] }));
    const cursorMoved = ownerSnapshotEtag(snapshot({ cursor: 11 }));
    const unreadChanged = ownerSnapshotEtag(snapshot({ unreadReplyItems: 2 }));
    const activityChanged = ownerSnapshotEtag(snapshot({ workspaces: [workspaceView(5_000, 'waiting')] }));

    expect(first).toMatch(/^W\/"[a-f0-9]{24}"$/);
    expect(clockTick).toBe(first);
    expect(cursorMoved).not.toBe(first);
    expect(unreadChanged).not.toBe(first);
    expect(activityChanged).not.toBe(first);
  });

  it('caches and coalesces owner snapshots, and never serves or caches a stale pre-mutation load', async () => {
    let now = 10_000;
    let resolveFirst!: (value: IMissionSnapshot) => void;
    const firstPromise = new Promise<IMissionSnapshot>((resolve) => { resolveFirst = resolve; });
    const load = vi.fn<() => Promise<IMissionSnapshot>>()
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce(snapshot({ cursor: 12, generatedAt: 10_500 }))
      .mockResolvedValueOnce(snapshot({ cursor: 13, generatedAt: 15_000 }));

    const pendingA = readCachedOwnerSnapshot(load, { ttlMs: 2_000, now: () => now });
    const pendingB = readCachedOwnerSnapshot(load, { ttlMs: 2_000, now: () => now });
    expect(load).toHaveBeenCalledTimes(1);

    // A mutation arrives while the first read is still in flight: callers after it must start a fresh read.
    broadcastMissionUpdate({ cursor: 12, workspaceId: 'ws-1' });
    const freshAfterMutation = await readCachedOwnerSnapshot(load, { ttlMs: 2_000, now: () => now });
    expect(load).toHaveBeenCalledTimes(2);
    expect(freshAfterMutation.snapshot.cursor).toBe(12);

    // Completing the old pre-mutation read must not overwrite the newer cached entry.
    resolveFirst(snapshot({ cursor: 10, generatedAt: 10_000 }));
    const [resA, resB] = await Promise.all([pendingA, pendingB]);
    expect(resA.snapshot.cursor).toBe(10);
    expect(resB.snapshot.cursor).toBe(10);

    const cached = await readCachedOwnerSnapshot(load, { ttlMs: 2_000, now: () => now + 500 });
    expect(load).toHaveBeenCalledTimes(2);
    expect(cached.snapshot.cursor).toBe(12);

    // After TTL expires, a fresh read runs.
    now += 2_500;
    const expired = await readCachedOwnerSnapshot(load, { ttlMs: 2_000, now: () => now });
    expect(load).toHaveBeenCalledTimes(3);
    expect(expired.snapshot.cursor).toBe(13);
  });

  it('coalesces and caches workspace views until TTL or explicit invalidation', async () => {
    let now = 20_000;
    const load = vi.fn(async () => [workspaceView(now)]);

    const [a, b] = await Promise.all([
      readCachedWorkspaceViews(load, { ttlMs: 10_000, now: () => now }),
      readCachedWorkspaceViews(load, { ttlMs: 10_000, now: () => now }),
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);

    await readCachedWorkspaceViews(load, { ttlMs: 10_000, now: () => now + 5_000 });
    expect(load).toHaveBeenCalledTimes(1);

    invalidateMissionSnapshotCache({ workspaces: true });
    await readCachedWorkspaceViews(load, { ttlMs: 10_000, now: () => now + 5_000 });
    expect(load).toHaveBeenCalledTimes(2);

    now += 15_000;
    await readCachedWorkspaceViews(load, { ttlMs: 10_000, now: () => now });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('broadcasts mission:updated through the global status manager when mounted', () => {
    const broadcast = vi.fn();
    (globalThis as unknown as { __ptStatusManager?: { broadcast: typeof broadcast } }).__ptStatusManager = { broadcast };

    broadcastMissionUpdate({ cursor: 42, workspaceId: 'ws-1', itemId: 'item-1' });

    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'mission:updated',
      cursor: 42,
      workspaceId: 'ws-1',
      itemId: 'item-1',
      at: expect.any(Number),
    }));
  });
});
