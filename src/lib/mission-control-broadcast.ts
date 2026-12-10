import { createHash } from 'crypto';
import type { IMissionSnapshot, IMissionWorkspaceView } from '@/types/mission-control';
import type { IMissionUpdatedMessage } from '@/types/status';

export const OWNER_SNAPSHOT_CACHE_MS = 2_000;
export const WORKSPACE_VIEWS_CACHE_MS = 10_000;

export interface ICachedOwnerSnapshot {
  snapshot: IMissionSnapshot;
  etag: string;
  cachedAt: number;
}

interface IMissionSnapshotCacheState {
  mutationEpoch: number;
  ownerCache: ICachedOwnerSnapshot | null;
  ownerInflight: { epoch: number; promise: Promise<ICachedOwnerSnapshot> } | null;
  workspaceViews: { views: IMissionWorkspaceView[]; cachedAt: number } | null;
  workspaceViewsInflight: Promise<IMissionWorkspaceView[]> | null;
}

const g = globalThis as unknown as {
  __ptMissionSnapshotCache?: IMissionSnapshotCacheState;
  __ptStatusManager?: { broadcast?: (msg: IMissionUpdatedMessage) => void };
};

const cacheState = (): IMissionSnapshotCacheState => {
  if (!g.__ptMissionSnapshotCache) {
    g.__ptMissionSnapshotCache = {
      mutationEpoch: 0,
      ownerCache: null,
      ownerInflight: null,
      workspaceViews: null,
      workspaceViewsInflight: null,
    };
  }
  return g.__ptMissionSnapshotCache;
};

/**
 * Weak ETag over the owner snapshot excluding purely wall-clock observation timestamps so idle polls
 * return 304 while any item, receipt state, thread, delivery, or workspace activity change busts it.
 */
export const ownerSnapshotEtag = (snapshot: IMissionSnapshot): string => {
  const { generatedAt: _generatedAt, workspaces, ...rest } = snapshot;
  void _generatedAt;
  const stableWorkspaces = workspaces.map((workspace) => ({
    ...workspace,
    evidence: {
      source: workspace.evidence.source,
      sourceId: workspace.evidence.sourceId,
      confidence: workspace.evidence.confidence,
    },
  }));
  const digest = createHash('sha256')
    .update(JSON.stringify({ ...rest, workspaces: stableWorkspaces }))
    .digest('hex')
    .slice(0, 24);
  return `W/"${digest}"`;
};

export const invalidateMissionSnapshotCache = (options: { workspaces?: boolean } = {}): void => {
  const state = cacheState();
  state.mutationEpoch += 1;
  state.ownerCache = null;
  if (options.workspaces) {
    state.workspaceViews = null;
    state.workspaceViewsInflight = null;
  }
};

export const broadcastMissionUpdate = (
  update: { cursor?: number; workspaceId?: string; itemId?: string; workspaces?: boolean } = {},
): void => {
  invalidateMissionSnapshotCache({ workspaces: update.workspaces });
  const message: IMissionUpdatedMessage = {
    type: 'mission:updated',
    ...(update.cursor !== undefined ? { cursor: update.cursor } : {}),
    ...(update.workspaceId ? { workspaceId: update.workspaceId } : {}),
    ...(update.itemId ? { itemId: update.itemId } : {}),
    at: Date.now(),
  };
  try {
    g.__ptStatusManager?.broadcast?.(message);
  } catch {
    // Best-effort push; polling remains the fallback.
  }
};

export const readCachedOwnerSnapshot = async (
  load: () => Promise<IMissionSnapshot>,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<ICachedOwnerSnapshot> => {
  const ttlMs = options.ttlMs ?? OWNER_SNAPSHOT_CACHE_MS;
  const now = options.now ?? Date.now;
  const state = cacheState();
  const currentNow = now();

  if (ttlMs > 0 && state.ownerCache && currentNow - state.ownerCache.cachedAt < ttlMs) {
    return state.ownerCache;
  }

  const epoch = state.mutationEpoch;
  if (state.ownerInflight && state.ownerInflight.epoch === epoch) {
    return state.ownerInflight.promise;
  }

  const promise = load().then((snapshot): ICachedOwnerSnapshot => {
    const entry: ICachedOwnerSnapshot = {
      snapshot,
      etag: ownerSnapshotEtag(snapshot),
      cachedAt: now(),
    };
    if (ttlMs > 0 && state.mutationEpoch === epoch) {
      state.ownerCache = entry;
    }
    return entry;
  }).finally(() => {
    if (state.ownerInflight?.promise === promise) {
      state.ownerInflight = null;
    }
  });

  state.ownerInflight = { epoch, promise };
  return promise;
};

export const readCachedWorkspaceViews = async (
  load: () => Promise<IMissionWorkspaceView[]>,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<IMissionWorkspaceView[]> => {
  const ttlMs = options.ttlMs ?? WORKSPACE_VIEWS_CACHE_MS;
  const now = options.now ?? Date.now;
  const state = cacheState();

  if (ttlMs > 0 && state.workspaceViews && now() - state.workspaceViews.cachedAt < ttlMs) {
    return state.workspaceViews.views;
  }

  if (state.workspaceViewsInflight) {
    return state.workspaceViewsInflight;
  }

  const promise = load().then((views) => {
    if (ttlMs > 0) {
      state.workspaceViews = { views, cachedAt: now() };
    }
    return views;
  }).finally(() => {
    if (state.workspaceViewsInflight === promise) {
      state.workspaceViewsInflight = null;
    }
  });

  state.workspaceViewsInflight = promise;
  return promise;
};

export const resetMissionSnapshotCacheForTests = (): void => {
  delete g.__ptMissionSnapshotCache;
};
