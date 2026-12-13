import { createHash } from 'crypto';
import type { IMissionSnapshot, IMissionWorkspaceView } from '@/types/mission-control';
import type { IMissionUpdatedMessage } from '@/types/status';

export const OWNER_SNAPSHOT_CACHE_MS = 2_000;
export const CLI_SNAPSHOT_CACHE_MS = 10_000;
export const WORKSPACE_VIEWS_CACHE_MS = 10_000;
const MAX_CLI_SNAPSHOT_CACHE = 16;

export interface ICachedOwnerSnapshot {
  snapshot: IMissionSnapshot;
  etag: string;
  cachedAt: number;
}

export interface ICachedCliSnapshot<T = unknown> {
  payload: T;
  jsonBuffer: Buffer;
  etag: string;
  stamp: string;
  cachedAt: number;
}

interface IMissionSnapshotCacheState {
  mutationEpoch: number;
  ownerCache: ICachedOwnerSnapshot | null;
  ownerInflight: { epoch: number; promise: Promise<ICachedOwnerSnapshot> } | null;
  cliSnapshots: Map<string, ICachedCliSnapshot>;
  cliInflight: Map<string, { epoch: number; stamp: string; promise: Promise<ICachedCliSnapshot> }>;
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
      cliSnapshots: new Map(),
      cliInflight: new Map(),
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

/** Weak ETag for a CLI mission-control snapshot excluding volatile wall-clock observation timestamps. */
export const cliSnapshotEtag = (payload: unknown): string => {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const { generatedAt: _generatedAt, workspaces, ...rest } = record;
    void _generatedAt;
    const stableWorkspaces = Array.isArray(workspaces)
      ? workspaces.map((workspace) => {
          if (!workspace || typeof workspace !== 'object') return workspace;
          const w = workspace as Record<string, unknown>;
          const ev = w.evidence && typeof w.evidence === 'object' ? w.evidence as Record<string, unknown> : null;
          return ev
            ? { ...w, evidence: { source: ev.source, sourceId: ev.sourceId, confidence: ev.confidence } }
            : w;
        })
      : workspaces;
    const digest = createHash('sha256')
      .update(JSON.stringify(workspaces === undefined ? rest : { ...rest, workspaces: stableWorkspaces }))
      .digest('hex')
      .slice(0, 24);
    return `W/"${digest}"`;
  }
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
  return `W/"${digest}"`;
};

export const invalidateMissionSnapshotCache = (options: { workspaces?: boolean } = {}): void => {
  const state = cacheState();
  state.mutationEpoch += 1;
  state.ownerCache = null;
  state.cliSnapshots.clear();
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

export const readCachedCliSnapshot = async <T>(
  key: string,
  stamp: string,
  load: () => Promise<T>,
  options: { ttlMs?: number; now?: () => number; shouldCache?: (payload: T) => boolean } = {},
): Promise<ICachedCliSnapshot<T>> => {
  const ttlMs = options.ttlMs ?? CLI_SNAPSHOT_CACHE_MS;
  const now = options.now ?? Date.now;
  const state = cacheState();
  const currentNow = now();

  const existing = state.cliSnapshots.get(key);
  if (ttlMs > 0 && existing && existing.stamp === stamp && currentNow - existing.cachedAt < ttlMs) {
    state.cliSnapshots.delete(key);
    state.cliSnapshots.set(key, existing);
    return existing as ICachedCliSnapshot<T>;
  }

  const epoch = state.mutationEpoch;
  const inflight = state.cliInflight.get(key);
  if (inflight && inflight.epoch === epoch && inflight.stamp === stamp) {
    return inflight.promise as Promise<ICachedCliSnapshot<T>>;
  }

  const promise: Promise<ICachedCliSnapshot<T>> = load().then((payload): ICachedCliSnapshot<T> => {
    const jsonBuffer = Buffer.from(JSON.stringify(payload), 'utf-8');
    const entry: ICachedCliSnapshot<T> = {
      payload,
      jsonBuffer,
      etag: cliSnapshotEtag(payload),
      stamp,
      cachedAt: now(),
    };
    const cacheAllowed = options.shouldCache ? options.shouldCache(payload) : true;
    if (ttlMs > 0 && cacheAllowed && state.mutationEpoch === epoch) {
      state.cliSnapshots.delete(key);
      state.cliSnapshots.set(key, entry);
      while (state.cliSnapshots.size > MAX_CLI_SNAPSHOT_CACHE) {
        state.cliSnapshots.delete(state.cliSnapshots.keys().next().value!);
      }
    }
    return entry;
  }).finally(() => {
    if (state.cliInflight.get(key)?.promise === promise) {
      state.cliInflight.delete(key);
    }
  });

  state.cliInflight.set(key, { epoch, stamp, promise });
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
