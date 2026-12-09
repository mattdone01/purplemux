import { recordOrchestrationLaunch } from '@/lib/orchestration-activity';
import { withOrchestrationMappingRead } from '@/lib/orchestration-mapping-lock';
import { IncomingMessage } from 'http';
import { WebSocket } from 'ws';
import { existsSync } from 'fs';
import { agentSide } from '@/lib/agent-side';
import type { IAgentWatch } from '@/lib/agent-side/types';
import { type ISessionWatcher } from '@/lib/providers/types';
import { readTailEntries, parseIncremental, parseJsonlContent } from './session-parser';
import { CodexParser, codexSessionIdFromJsonlPath, createCodexParser, parseCodexContent, readTailCodexEntries } from './session-parser-codex';
import { CLAUDE_PROVIDER_ID } from '@/lib/providers/claude';
import { CODEX_PROVIDER_ID } from '@/lib/providers/codex';
import { findCodexSessionByIdOrFail } from '@/lib/providers/codex/session-detection';
import { GROK_PROVIDER_ID } from '@/lib/providers/grok';
import { findGrokSessionByIdOrFail } from '@/lib/providers/grok/session-store';
import { grokHomeFromJsonlPath } from '@/lib/providers/grok/paths';
import { workspaceIdForGrokHome } from '@/lib/grok-home';
import { GrokParser, createGrokParser, readTailGrokEntries } from './session-parser-grok';
import { AGY_PROVIDER_ID } from '@/lib/providers/agy';
import { findAgySessionById } from '@/lib/providers/agy/session-store';
import { AgyParser, createAgyParser, readTailAgyEntries } from './session-parser-agy';
import { isAgyJsonlPath, isCodexJsonlPath, isGrokJsonlPath } from './path-validation';
import { isSafeSegment } from './confine';
import { getSessionPanePid, checkTerminalProcess, sendKeys, getSessionCwd, getPaneTitle } from './tmux';
import { sessionHostOf } from './session-host';
import { remoteTranscriptCopy, syncRemoteTranscript } from './remote-transcript';
import { cwdToProjectPath } from './session-list';
import { EMPTY_PENDING } from './buffer-lines';
import { buildSessionKey } from './session-key';
import { canLoadOlder } from './timeline-paging';
import { listSessionScopes, sessionScopeFor } from './session-scope';
import { readCodexSessionHead } from './codex-session-list';
import { workspaceIdFromSessionName } from './workspace-home';
import {
  updateTabAgentSessionId,
  updateTabAgentState,
  updateTabAgentSummary,
  updateTabLastUserMessage,
  parseSessionName,
} from './layout-store';
import { getStatusManager } from './status-manager';
import {
  prepareCodexManagedLaunch,
  submitCodexManagedLaunch,
  waitForCodexManagedLaunch,
} from './providers/codex/managed-launch';
import { getProviderByPanelType } from '@/lib/providers';
import type { IAgentProvider } from '@/lib/providers';
import { resolveAgentLaunchPolicyForSession } from '@/lib/agent-launch-policy';
import { extractSessionIdFromJsonlPath, readSessionStats } from './session-stats';
import { readCodexTimelineSessionStats } from './stats/jsonl-parser-codex';
import type { TTimelineServerMessage, IChunkReadResult, IInitMeta, ITimelineEntry, ISessionInfo, ISessionStats } from '@/types/timeline';
import path from 'path';
import { agentPresence, isAllowedJsonlPathReal, transcriptSource } from './path-validation';
import { READ_FAILED } from './timeline-read-failure';
import { failureCode, isAbsentRead, type ITranscriptSource } from './transcript-source';
import type { IAgentFilePin } from '@/lib/agent-side/types';
import { createLogger } from '@/lib/logger';

const log = createLogger('timeline');

const HEARTBEAT_INTERVAL = 30_000;
const HEARTBEAT_TIMEOUT = 90_000;
const DEBOUNCE_MS = 50;
const BACKPRESSURE_LIMIT = 1024 * 1024;
const MAX_WATCHERS = 32;
const MAX_CONNECTIONS = 32;
const MAX_WATCHER_RETRIES = 3;
const MAX_INIT_ENTRIES = 128;
/** The bytes `readFirstTimestamp` reads: what its stream read before (`end: 4096`, inclusive). */
const FIRST_TIMESTAMP_BYTES = 4097;

const resolveAgentSummary = async (
  provider: IAgentProvider,
  sessionName: string,
  jsonlSummary: string | null | undefined,
): Promise<string | null> => {
  const paneTitle = await getPaneTitle(sessionName);
  return provider.parsePaneTitle(paneTitle) ?? jsonlSummary ?? null;
};

interface ITimelineConnection {
  ws: WebSocket;
  sessionName: string;
  panePid: number;
  provider: IAgentProvider;
  heartbeatTimer: ReturnType<typeof setInterval>;
  lastHeartbeat: number;
  currentJsonlPath: string | null;
  cleaned: boolean;
  /** A remote tab's copy refresh (ADR-0022): it has no local pane to watch. */
  remoteTimer?: ReturnType<typeof setInterval>;
  /** The copy the remote tab's hook bound last, apart from the viewer's own subscription. */
  remoteBound?: string;
  /** Whether the viewer is subscribed to remoteBound: false while that copy does not exist yet. */
  remoteLive?: boolean;
}

interface IFileWatcher {
  watcher: IAgentWatch | null;
  jsonlPath: string;
  offset: number;
  pendingBuffer: Buffer;
  connections: Set<WebSocket>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
  sessionName: string;
  provider: IAgentProvider;
  summaryResolved: boolean;
  processing: boolean;
  pendingChange: boolean;
  initOffsets: Map<WebSocket, number>;
  /**
   * Providers whose entry identity is not the Claude record `uuid` keep parse
   * state across reads: Codex correlates calls to results, grok counts update
   * ordinals and coalesces streamed chunks.
   */
  streamParser: CodexParser | GrokParser | AgyParser | null;
  isCodex: boolean;
  isGrok: boolean;
  isAgy: boolean;
  /**
   * The transcript, read only through the agent side (S5b2-2a): every read is a tail judged on its opened descriptor and
   * checked against the source's pin. A client's watch is pinned to the file checked at subscribe; the server's own
   * watch takes the pin of its first read.
   */
  source: ITranscriptSource;
  /** Whether a client named the file (S10): a read that finds another file then ends the watch, never follows it. */
  clientPinned: boolean;
  /**
   * A re-read after a rewrite failed (later_timeline_empty_on_error): the offset and the rewrite mark name nothing, so
   * the next change runs the re-read first, never an incremental read from the old offset.
   */
  reinitPending: boolean;
  /**
   * Settles when the first client's first read of the watch settled: the watch then holds that client, or is gone
   * (#179 r1 (1)). A client that joins waits for it, so it never joins a watch that its first read then removes.
   */
  firstRead: Promise<void>;
  settleFirstRead: () => void;
}

const FORBIDDEN_PATH: TTimelineServerMessage = { type: 'timeline:error', code: 'forbidden-path', message: 'Not allowed path' };

/**
 * A transcript read that failed for another reason than a refusal or a file not written yet (the source's `failure`):
 * an unknown read, never an empty timeline. The client keeps the entries it holds and offers Retry.
 */
const readFailedMessage = (readCode: string): TTimelineServerMessage => ({
  type: 'timeline:error', code: READ_FAILED, readCode, message: 'The transcript could not be read',
});

/** The client's watch ends: its path no longer names the file checked at subscribe. */
const refusePinned = (fw: IFileWatcher) => {
  log.warn({ jsonlPath: fw.jsonlPath }, 'a watched transcript no longer names the file checked at subscribe: watch stopped');
  for (const ws of fw.connections) sendJson(ws, FORBIDDEN_PATH);
  fw.connections.clear();
  fw.pendingChange = false;
  removeFileWatcher(fw.jsonlPath);
};

type TTranscriptCheck = { ok: true; pin: IAgentFilePin | null } | { ok: false; refusal: TTimelineServerMessage };

/**
 * S10: the check of a transcript a client named, made on the OPENED descriptor (a tail of no bytes, S5b2-2a); its dev
 * and ino become the watcher's pin. A file not written yet passes on its path (`isAllowedJsonlPathReal`) with no pin.
 * A read that failed for another reason than a refusal is read-failed, never forbidden-path (later_timeline_empty_on_error).
 */
const checkClientTranscript = async (jsonlPath: unknown): Promise<TTranscriptCheck> => {
  let source: ITranscriptSource | null = null;
  try {
    source = transcriptSource(jsonlPath);
    return { ok: true, pin: (await source.tail(0, 0)).pin };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && (await isAllowedJsonlPathReal(jsonlPath))) return { ok: true, pin: null };
    const failure = source?.failure ?? null;
    return { ok: false, refusal: failure ? readFailedMessage(failure) : FORBIDDEN_PATH };
  }
};

/** Whether something is there, as the agent side answers; `failed` (a refusal or an unknown read) is never `absent`. */
type TProbe = { kind: 'present' } | { kind: 'absent' } | { kind: 'failed'; message: TTimelineServerMessage };

/** Whether a transcript is there: a tail of no bytes, judged under its read rule (#179 r1 (2)). */
const probeTranscript = async (jsonlPath: string): Promise<TProbe> => {
  const source = transcriptSource(jsonlPath);
  try {
    await source.tail(0, 0);
    return { kind: 'present' };
  } catch (err) {
    if (isAbsentRead(source, err)) return { kind: 'absent' };
    return { kind: 'failed', message: source.failure ? readFailedMessage(source.failure) : FORBIDDEN_PATH };
  }
};

/** Whether a project folder is there (S5b2-2d). */
const probeFolder = async (dir: string): Promise<TProbe> => {
  const presence = await agentPresence(dir);
  if (typeof presence === 'object') return { kind: 'failed', message: readFailedMessage(presence.code) };
  return { kind: presence ? 'present' : 'absent' };
};

interface IJsonlWatcher {
  stop: () => void;
}

const gTimeline = globalThis as unknown as {
  __pmuxTimelineConnections?: Map<WebSocket, ITimelineConnection>;
  __pmuxTimelineFileWatchers?: Map<string, IFileWatcher>;
  __pmuxTimelineSessionWatchers?: Map<string, ISessionWatcher>;
  __pmuxTimelinePendingJsonlWatchers?: Map<string, IJsonlWatcher>;
};

if (!gTimeline.__pmuxTimelineConnections) gTimeline.__pmuxTimelineConnections = new Map();
if (!gTimeline.__pmuxTimelineFileWatchers) gTimeline.__pmuxTimelineFileWatchers = new Map();
if (!gTimeline.__pmuxTimelineSessionWatchers) gTimeline.__pmuxTimelineSessionWatchers = new Map();
if (!gTimeline.__pmuxTimelinePendingJsonlWatchers) gTimeline.__pmuxTimelinePendingJsonlWatchers = new Map();

const connections = gTimeline.__pmuxTimelineConnections;
const fileWatchers = gTimeline.__pmuxTimelineFileWatchers;
const sessionWatchers = gTimeline.__pmuxTimelineSessionWatchers;
const pendingJsonlWatchers = gTimeline.__pmuxTimelinePendingJsonlWatchers;

const canSend = (ws: WebSocket): boolean =>
  ws.readyState === WebSocket.OPEN && ws.bufferedAmount < BACKPRESSURE_LIMIT;

/** The clients whose screen shows read-failed: the last init or read-failed they were sent was a read-failed. */
const showsReadFailed = new WeakSet<WebSocket>();

const sendJson = (ws: WebSocket, msg: TTimelineServerMessage) => {
  if (canSend(ws)) {
    ws.send(JSON.stringify(msg));
    if (msg.type === 'timeline:init') showsReadFailed.delete(ws);
    else if (msg.type === 'timeline:error' && msg.code === READ_FAILED) showsReadFailed.add(ws);
  }
};

const readTimelineSessionStats = async (
  jsonlPath: string,
  sessionId: string,
  isCodex: boolean,
): Promise<ISessionStats | null> => {
  try {
    if (isCodex) return await readCodexTimelineSessionStats(jsonlPath);
    return sessionId ? await readSessionStats(sessionId) : null;
  } catch (err) {
    // A transcript the stats cannot read (S5b2-2c: the codex reader rejects) is "no stats": the init still goes out.
    log.warn({ err }, 'timeline session stats unreadable');
    return null;
  }
};

export const broadcastSessionStats = (stats: ISessionStats) => {
  for (const fw of fileWatchers.values()) {
    if (extractSessionIdFromJsonlPath(fw.jsonlPath) !== stats.sessionId) continue;
    for (const ws of fw.connections) {
      sendJson(ws, { type: 'timeline:stats-update', sessionStats: stats });
    }
  }
};

const sendEmptyInit = (ws: WebSocket, sessionId = '', isClaudeStarting = false) => {
  sendJson(ws, {
    type: 'timeline:init',
    entries: [],
    sessionId,
    totalEntries: 0,
    startByteOffset: 0,
    hasMore: false,
    ...(isClaudeStarting && { isClaudeStarting: true }),
  });
};

const MAX_USER_MESSAGE_LENGTH = 200;

const findLastUserMessage = (entries: ITimelineEntry[]): string | null => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === 'user-message' && entry.text.trim()) {
      const text = entry.text.trim();
      return text.length > MAX_USER_MESSAGE_LENGTH
        ? text.slice(0, MAX_USER_MESSAGE_LENGTH) + '…'
        : text;
    }
  }
  return null;
};

const subscribeAndUpdateSummary = async (
  ws: WebSocket,
  jsonlPath: string,
  sessionId: string | undefined,
  sessionName: string,
  provider: IAgentProvider,
) => {
  const jsonlSummary = await subscribeToFile(ws, jsonlPath, sessionId, sessionName, provider);
  const summary = await resolveAgentSummary(provider, sessionName, jsonlSummary);
  await updateTabAgentState(sessionName, provider, {
    sessionId: sessionId ?? provider.sessionIdFromJsonlPath(jsonlPath),
    jsonlPath,
    summary,
  }).catch(() => {});
};

const broadcastToWatcher = (watcherKey: string, msg: TTimelineServerMessage) => {
  const fw = fileWatchers.get(watcherKey);
  if (!fw) return;
  const str = JSON.stringify(msg);
  for (const ws of fw.connections) {
    if (canSend(ws)) {
      ws.send(str);
    }
  }
};

const readBoundedEntries = async (
  source: ITranscriptSource, from: number, to: number,
): Promise<import('@/types/timeline').ITimelineEntry[]> => {
  if (to - from <= 0) return [];
  const content = (await source.range(from, to)).data.toString('utf-8');
  return isCodexJsonlPath(source.path)
    ? parseCodexContent(content, from, codexSessionIdFromJsonlPath(source.path))
    : parseJsonlContent(content, from);
};

/**
 * A new watcher's parser must END UP holding the state for the whole file, so
 * it reads the tail itself; a watcher that already exists is mid-stream and
 * must not be rewound, so a throwaway parse serves the joining client.
 */
/**
 * The tail a client is sent at subscribe. A new watcher reads through its own source (its parser too), which sets the
 * rewrite mark at the offset the watcher stores. A client that joins a running watcher reads through `source`, a fork:
 * the watcher's mark stays at its offset (#147 review r1 (1)).
 */
const readInitEntries = async (
  fw: IFileWatcher,
  isNewWatcher: boolean,
  maxEntries: number,
  source: ITranscriptSource = fw.source,
): Promise<IChunkReadResult> => {
  const parser = fw.streamParser;
  if (!parser) return readTailEntries(source, maxEntries);
  if (isNewWatcher) return parser.parseTail(maxEntries);
  return fw.isCodex
    ? readTailCodexEntries(source, maxEntries)
    : fw.isAgy
      ? readTailAgyEntries(source, maxEntries)
      : readTailGrokEntries(source, maxEntries);
};

/**
 * The watched file was rewritten (consult ruling 3), or, for the server's own watch, the path now names another file
 * (consult ruling 7): every client gets the file again from its tail, as at subscribe, never an append of old entries.
 * A client's watch whose file was replaced ends (S10).
 */
const reinitWatcher = async (fw: IFileWatcher, repinned = false): Promise<void> => {
  let moved = repinned;
  if (fw.source.refused) {
    if (fw.clientPinned) {
      refusePinned(fw);
      return;
    }
    fw.source.repin();
    moved = true;
  }
  fw.pendingBuffer = EMPTY_PENDING;
  const result = await readInitEntries(fw, true, MAX_INIT_ENTRIES);
  if (fw.source.refused) {
    refusePinned(fw);
    return;
  }
  const failure = fw.source.failure;
  fw.reinitPending = failure !== null;
  if (failure) {
    // An unknown read: no client gets an empty init. Each keeps its entries and gets read-failed, and the next change
    // runs this re-read first. A watch that moved is armed on the path now, so a write to the new file is seen.
    log.warn({ jsonlPath: fw.jsonlPath, code: failure }, 'a rewritten transcript could not be read again');
    broadcastToWatcher(fw.jsonlPath, readFailedMessage(failure));
    if (moved) rearmFileWatch(fw);
    return;
  }
  log.info({ jsonlPath: fw.jsonlPath }, 'a watched transcript was rewritten: its clients are sent it again');
  fw.offset = result.fileSize;
  fw.initOffsets.clear();
  for (const ws of fw.connections) {
    if (canSend(ws)) await sendInit(ws, fw, result, undefined, fw.sessionName);
  }
  // The path names another file now: a watch armed on the old one sees nothing more (#147 review r1 (5)). It is armed
  // again only now, after the offset and the rewrite mark name the new file, because an arm reads once at once.
  if (moved) rearmFileWatch(fw);
};

const processFileChange = async (fw: IFileWatcher) => {
  if (fw.processing) {
    fw.pendingChange = true;
    return;
  }
  fw.processing = true;
  try {
    if (fw.reinitPending) {
      await reinitWatcher(fw);
      return;
    }
    const prevOffset = fw.offset;
    const parser = fw.streamParser;
    const read = parser ? await parser.parseIncremental() : await parseIncremental(fw.source, fw.offset, fw.pendingBuffer);
    if (fw.source.refused || read.rewritten) {
      await reinitWatcher(fw);
      return;
    }
    const { newEntries, newOffset, pendingBuffer } = read;
    fw.pendingBuffer = pendingBuffer;
    if (fw.streamParser) fw.offset = newOffset;
    if (newEntries.length > 0) {
      fw.offset = newOffset;

      const msg: TTimelineServerMessage = { type: 'timeline:append', entries: newEntries };
      const str = JSON.stringify(msg);
      const partialReads: Promise<void>[] = [];
      for (const ws of fw.connections) {
        if (!canSend(ws)) continue;
        const initOffset = fw.initOffsets.get(ws);
        // A grok entry's identity is its update ordinal, so a client that joined
        // mid-stream cannot be served a byte window. It gets the whole batch and
        // upserts by (sessionKey, seq) — which is the contract, and which makes
        // a repeat of an entry it already holds a no-op.
        if (initOffset !== undefined && !fw.isGrok && !fw.isAgy) {
          if (newOffset <= initOffset) {
            continue;
          }
          fw.initOffsets.delete(ws);
          if (prevOffset < initOffset) {
            partialReads.push(
              readBoundedEntries(fw.source.fork(), initOffset, newOffset)
                .then((entries) => {
                  if (entries.length > 0 && canSend(ws)) {
                    const partialMsg: TTimelineServerMessage = { type: 'timeline:append', entries };
                    ws.send(JSON.stringify(partialMsg));
                  }
                })
                .catch(() => {}),
            );
            continue;
          }
        }
        ws.send(str);
      }
      if (partialReads.length > 0) {
        await Promise.all(partialReads);
      }

      const lastMsg = findLastUserMessage(newEntries);
      if (lastMsg) {
        await updateTabLastUserMessage(fw.sessionName, lastMsg).catch(() => {});
        getStatusManager().notifyLastUserMessage(fw.sessionName, lastMsg);
      }

      if (!fw.summaryResolved && newEntries.some((e) => e.type === 'assistant-message')) {
        fw.summaryResolved = true;
        const summary = await resolveAgentSummary(fw.provider, fw.sessionName, undefined);
        if (summary) {
          await updateTabAgentSummary(fw.sessionName, fw.provider, summary).catch(() => {});
        }
      }
    }

    if (fw.isCodex && newOffset !== prevOffset) {
      const sessionStats = await readCodexTimelineSessionStats(fw.jsonlPath).catch(() => null);
      if (sessionStats) {
        const msg: TTimelineServerMessage = { type: 'timeline:stats-update', sessionStats };
        const str = JSON.stringify(msg);
        for (const ws of fw.connections) {
          if (canSend(ws)) ws.send(str);
        }
      }
    }
  } finally {
    fw.processing = false;
    if (fw.pendingChange) {
      fw.pendingChange = false;
      processFileChange(fw);
    }
  }
};

// S5b2: the transcript watch goes through the agent side (a runner holds it in service-user mode). An event is
// content-free; processFileChange reads the new bytes. A retry starts only while this watcher is still registered. Each
// arm, the first and a re-arm, reads the file once when it is armed: a write before arming sends no event (r2 B).
const startFileWatch = (fw: IFileWatcher) => {
  const handle = agentSide().watch({ path: fw.jsonlPath, kind: 'file' }, {
    onChange: () => {
      if (fw.debounceTimer) clearTimeout(fw.debounceTimer);
      fw.debounceTimer = setTimeout(() => processFileChange(fw), DEBOUNCE_MS);
    },
    onLost: () => {
      if (fw.watcher !== handle) return;
      fw.watcher = null;
      if (fw.retryCount < MAX_WATCHER_RETRIES) {
        fw.retryCount++;
        setTimeout(() => {
          if (fileWatchers.get(fw.jsonlPath) === fw && fw.watcher === null) startFileWatch(fw);
        }, 1000);
      } else {
        broadcastToWatcher(fw.jsonlPath, {
          type: 'timeline:error',
          code: 'watcher-failed',
          message: 'File watch failed (retries exceeded)',
        });
      }
    },
  });
  fw.watcher = handle;
  handle.ready.then(() => {
    if (fw.watcher === handle && fileWatchers.get(fw.jsonlPath) === fw) void processFileChange(fw);
  }, (err: NodeJS.ErrnoException) => {
    if (fw.watcher === handle) fw.watcher = null;
    // A missing file is the old quiet case; any other refusal (a path the side will not watch) is worth a line.
    if (err?.code !== 'ENOENT') log.warn({ jsonlPath: fw.jsonlPath, code: err?.code, err: err?.message }, 'transcript watch refused');
  });
};

/** Closes the transcript watch and arms a new one on the path, for a watcher that moved to the file the path names now. */
const rearmFileWatch = (fw: IFileWatcher) => {
  if (!fw.watcher || fileWatchers.get(fw.jsonlPath) !== fw) return;
  fw.watcher.close();
  fw.watcher = null;
  fw.retryCount = 0;
  startFileWatch(fw);
};

const removeFileWatcher = (jsonlPath: string) => {
  const fw = fileWatchers.get(jsonlPath);
  if (!fw) return;
  if (fw.watcher) fw.watcher.close();
  if (fw.debounceTimer) clearTimeout(fw.debounceTimer);
  fw.streamParser?.dispose();
  fileWatchers.delete(jsonlPath);
};

/** The timestamp of the file's first record, from its first 4 KiB (a tail of the pinned file, S5b2-2a). */
const readFirstTimestamp = async (source: ITranscriptSource): Promise<string | null> => {
  try {
    const head = (await source.range(0, FIRST_TIMESTAMP_BYTES)).data.toString('utf-8');
    const line = head.split('\n').find((l) => l.trim());
    if (!line) return null;
    const obj = JSON.parse(line);
    if (obj.timestamp) return new Date(obj.timestamp).toISOString();
  } catch { /* a read error or a malformed first line */ }
  return null;
};

const computeInitMeta = (entries: ITimelineEntry[], fileSize: number, createdAtOverride?: string | null, customTitle?: string): IInitMeta => {
  let createdAt: string | null = null;
  let updatedAt: string | null = null;
  let lastTimestamp = 0;
  let userCount = 0;
  let assistantCount = 0;

  for (const entry of entries) {
    if (!createdAt && entry.timestamp) {
      createdAt = new Date(entry.timestamp).toISOString();
    }
    if (entry.timestamp) {
      lastTimestamp = Math.max(lastTimestamp, entry.timestamp);
    }
    updatedAt = new Date(entry.timestamp).toISOString();

    if (entry.type === 'user-message') userCount++;
    else if (entry.type === 'assistant-message') assistantCount++;
  }

  return {
    createdAt: createdAtOverride ?? createdAt,
    updatedAt,
    lastTimestamp,
    fileSize,
    userCount,
    assistantCount,
    customTitle,
  };
};

/** The `timeline:init` a client gets for `result`, the tail of the watched file (at subscribe, and after a rewrite). */
const sendInit = async (
  ws: WebSocket, fw: IFileWatcher, result: IChunkReadResult, sessionId: string | undefined, sessionName: string,
): Promise<void> => {
  const { jsonlPath, provider } = fw;
  const firstTimestamp = result.hasMore ? await readFirstTimestamp(fw.source.fork()) : null;
  const meta = computeInitMeta(result.entries, result.fileSize, firstTimestamp, result.customTitle);

  const resolvedSessionId = sessionId ?? provider.sessionIdFromJsonlPath(jsonlPath) ?? '';
  // Codex keys its rollouts by cwd, so its scope comes from the transcript's own
  // `session_meta`, not from the tmux session name — the same input search and
  // sessions-v2 derive from, through the same function.
  const sessionKey = resolvedSessionId
    ? buildSessionKey({
      provider: provider.id,
      workspaceId: sessionScopeFor({
        provider: provider.id,
        scopes: fw.isCodex || fw.isAgy ? await listSessionScopes() : [],
        // grok isolates by GROK_HOME, and the transcript sits inside it, so the
        // owning workspace is read off the path rather than from the tmux name.
        workspaceId: provider.id === GROK_PROVIDER_ID
          ? workspaceIdForGrokHome(grokHomeFromJsonlPath(jsonlPath))
          : workspaceIdFromSessionName(sessionName),
        cwd: fw.isCodex
          ? (await readCodexSessionHead(jsonlPath)).cwd
          : fw.isAgy
            ? (await findAgySessionById(resolvedSessionId))?.cwd ?? null
            : null,
      }).workspaceId,
      sessionId: resolvedSessionId,
    })
    : undefined;
  const sessionStats = await readTimelineSessionStats(jsonlPath, resolvedSessionId, fw.isCodex);

  sendJson(ws, {
    type: 'timeline:init',
    entries: result.entries,
    sessionId: resolvedSessionId,
    sessionKey,
    totalEntries: result.entries.length,
    startByteOffset: result.startByteOffset,
    // F6: never advertise older entries the client cannot actually fetch. The
    // cursor is a byte offset for Claude and Codex and an update ordinal for
    // grok, and either is 0 when the init already starts at the first entry.
    hasMore: result.hasMore && canLoadOlder(jsonlPath, result.startByteOffset),
    jsonlPath,
    summary: result.summary,
    meta,
    sessionStats,
  });
};

const subscribeToFile = async (
  ws: WebSocket,
  jsonlPath: string,
  sessionId: string | undefined,
  sessionName: string,
  provider: IAgentProvider,
  pin?: IAgentFilePin | null,
): Promise<string | undefined> => {
  const sendNotWrittenYet = () => {
    sendJson(ws, { type: 'timeline:init', entries: [], sessionId: sessionId ?? '', totalEntries: 0, startByteOffset: 0, hasMore: false, jsonlPath });
    return undefined;
  };
  // A client's file that did not exist at its check (pin null) is served as not written yet, never read unchecked.
  if (pin === null) return sendNotWrittenYet();
  // Whether the path names a file now, read through the agent side (#179 r1 (2)): an absent file is not written yet;
  // a read that failed is read-failed, never an empty init.
  const probe = await probeTranscript(jsonlPath);
  if (probe.kind === 'absent') return sendNotWrittenYet();
  if (probe.kind === 'failed') {
    sendJson(ws, probe.message);
    return undefined;
  }
  return joinFileWatch(ws, jsonlPath, sessionId, sessionName, provider, pin);
};

/**
 * The client joins the transcript's watch, or creates it. A watch whose first read fails is removed (later_timeline_
 * empty_on_error), so a client joins only after the first client's first read settled (#179 r1 (1)). A client whose
 * watch is gone, after that wait or after its own read (every client left), joins again: it creates the watch or joins
 * one created since. Each pass that joins again follows the removal of the watch it joined, so the passes end.
 */
const joinFileWatch = async (
  ws: WebSocket,
  jsonlPath: string,
  sessionId: string | undefined,
  sessionName: string,
  provider: IAgentProvider,
  pin: IAgentFilePin | undefined,
): Promise<string | undefined> => {
  const joinAgain = () => joinFileWatch(ws, jsonlPath, sessionId, sessionName, provider, pin);
  let fw = fileWatchers.get(jsonlPath);
  const isNewWatcher = !fw;

  if (fw) {
    await fw.firstRead;
    // A socket that closed while it waited joins nothing and reads nothing.
    if (ws.readyState !== WebSocket.OPEN) return undefined;
    if (fileWatchers.get(jsonlPath) !== fw) return joinAgain();
  } else {
    if (fileWatchers.size >= MAX_WATCHERS) {
      sendJson(ws, { type: 'timeline:error', code: 'max-watchers', message: 'Too many active watchers' });
      return;
    }
    const isCodex = provider.id === CODEX_PROVIDER_ID || isCodexJsonlPath(jsonlPath);
    const isGrok = provider.id === GROK_PROVIDER_ID || isGrokJsonlPath(jsonlPath);
    const isAgy = provider.id === AGY_PROVIDER_ID || isAgyJsonlPath(jsonlPath);
    const source = transcriptSource(jsonlPath, pin ?? null);
    let settleFirstRead: () => void = () => {};
    const firstRead = new Promise<void>((resolve) => { settleFirstRead = resolve; });
    fw = {
      watcher: null,
      jsonlPath,
      offset: 0,
      pendingBuffer: EMPTY_PENDING,
      connections: new Set(),
      debounceTimer: null,
      retryCount: 0,
      sessionName,
      provider,
      summaryResolved: false,
      processing: false,
      pendingChange: false,
      initOffsets: new Map(),
      streamParser: isCodex
        ? createCodexParser(source)
        : isGrok
          ? createGrokParser(source)
          : isAgy
            ? createAgyParser(source)
            : null,
      isCodex,
      isGrok,
      isAgy,
      source,
      clientPinned: Boolean(pin),
      reinitPending: false,
      firstRead,
      settleFirstRead,
    };
    fileWatchers.set(jsonlPath, fw);
  }

  try {
    return await readAndJoin(ws, fw, isNewWatcher, joinAgain, sessionId, sessionName, pin);
  } finally {
    // The clients that wait to join go on: the watch now holds this client, or is gone.
    if (isNewWatcher) fw.settleFirstRead();
  }
};

/** The client's first read of the watch [fw], then its init; a failed read, a refusal or a closed socket joins nothing. */
const readAndJoin = async (
  ws: WebSocket,
  fw: IFileWatcher,
  isNewWatcher: boolean,
  joinAgain: () => Promise<string | undefined>,
  sessionId: string | undefined,
  sessionName: string,
  pin: IAgentFilePin | undefined,
): Promise<string | undefined> => {
  const { jsonlPath } = fw;
  const refuse = (message: TTimelineServerMessage = FORBIDDEN_PATH) => {
    // A new watch that this client could not read is removed: only this watch, never one registered since.
    if (isNewWatcher && fileWatchers.get(jsonlPath) === fw) removeFileWatcher(jsonlPath);
    sendJson(ws, message);
    return undefined;
  };
  if (pin) {
    // A client must name the file the watch reads: the first client's checked file, or the one the server's watch read.
    if (!fw.source.adopt(pin)) return refuse();
    fw.clientPinned = true;
  }
  const watched = fw;
  const initReader = () => (isNewWatcher ? watched.source : watched.source.fork());
  let reader = initReader();
  let result = await readInitEntries(fw, isNewWatcher, MAX_INIT_ENTRIES, reader);
  if (reader.refused && !fw.clientPinned) {
    // The server's own watch follows its path (consult ruling 7): the path now names another file, so it reads that.
    fw.source.repin();
    // Its clients, and its offset and parse state, follow the new file before this client joins.
    if (!isNewWatcher) await reinitWatcher(fw, true);
    reader = initReader();
    result = await readInitEntries(fw, isNewWatcher, MAX_INIT_ENTRIES, reader);
  }
  if (reader.refused) return refuse();
  // An unknown read (later_timeline_empty_on_error): read-failed, never an empty init; the client is not added.
  if (reader.failure) return refuse(readFailedMessage(reader.failure));
  // The socket closed while it read: it joins nothing, and a new watch with no client is removed.
  if (ws.readyState !== WebSocket.OPEN) return refuse();
  // The watch is gone (every client left while this one read): join again.
  if (fileWatchers.get(jsonlPath) !== fw) return joinAgain();
  fw.connections.add(ws);

  if (result.errorCount > 0) {
    sendJson(ws, {
      type: 'timeline:error',
      code: 'parse-error',
      message: `JSONL parsing: ${result.errorCount} errors (lines skipped)`,
    });
  }

  if (isNewWatcher) {
    fw.offset = result.fileSize;
    startFileWatch(fw);
  }

  await sendInit(ws, fw, result, sessionId, sessionName);

  if (!isNewWatcher) {
    fw.initOffsets.set(ws, result.fileSize);
  }

  if (sessionName) {
    const lastMsg = findLastUserMessage(result.entries);
    if (lastMsg) {
      await updateTabLastUserMessage(sessionName, lastMsg).catch(() => {});
      getStatusManager().notifyLastUserMessage(sessionName, lastMsg);
    }
  }

  return result.summary;
};

const unsubscribeFromFile = (ws: WebSocket, jsonlPath: string) => {
  const fw = fileWatchers.get(jsonlPath);
  if (!fw) return;
  // A socket the watch does not hold (its subscribe failed, or it still waits to join) removes nothing (#179 r1 (1)).
  if (!fw.connections.delete(ws)) return;
  fw.initOffsets.delete(ws);
  if (fw.connections.size === 0) {
    removeFileWatcher(jsonlPath);
  }
};

const getSessionConnections = (sessionName: string): ITimelineConnection[] => {
  const result: ITimelineConnection[] = [];
  for (const [, conn] of connections) {
    if (conn.sessionName === sessionName) {
      result.push(conn);
    }
  }
  return result;
};

const cancelJsonlWatcher = (sessionName: string) => {
  const w = pendingJsonlWatchers.get(sessionName);
  if (w) {
    w.stop();
    pendingJsonlWatchers.delete(sessionName);
  }
};

/**
 * Waits for a starting session's transcript. Every check asks the agent side (S5b2-2d), so each one is a wait: the
 * watcher is registered before the first, and a check that ends after `stop` does nothing. A check that fails is
 * read-failed for the clients that show no transcript; a watch that is armed stays, and its next event checks again.
 */
const watchForJsonlFile = (
  sessionName: string,
  sessionId: string,
  cwd: string,
  provider: IAgentProvider,
) => {
  cancelJsonlWatcher(sessionName);

  const projectDir = cwdToProjectPath(cwd, sessionName);
  const jsonlFilename = `${sessionId}.jsonl`;
  const expectedJsonlPath = path.join(projectDir, jsonlFilename);

  let dirWatcher: IAgentWatch | null = null;
  let parentWatcher: IAgentWatch | null = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (dirWatcher) { dirWatcher.close(); dirWatcher = null; }
    if (parentWatcher) { parentWatcher.close(); parentWatcher = null; }
  };

  /** Ends this wait. Only before a stop: after one, the session's entry may be a later wait's. */
  const finish = () => {
    stop();
    pendingJsonlWatchers.delete(sessionName);
  };

  const reportFailure = (message: TTimelineServerMessage) => {
    for (const c of getSessionConnections(sessionName)) {
      if (!c.currentJsonlPath) sendJson(c.ws, message);
    }
  };

  /**
   * The read works and there is no transcript yet: a read-failed still on screen gives way to the empty init. Only for
   * Claude: this wait looks in the Claude folder, so its "absent" says nothing about a Codex or Grok transcript.
   */
  const reportAbsent = () => {
    if (provider.id !== CLAUDE_PROVIDER_ID) return;
    for (const c of getSessionConnections(sessionName)) {
      if (!c.currentJsonlPath && showsReadFailed.has(c.ws)) sendEmptyInit(c.ws, sessionId);
    }
  };

  const onJsonlFound = async () => {
    finish();
    await updateTabAgentSessionId(sessionName, provider, sessionId).catch(() => {});

    const wsConns = getSessionConnections(sessionName);
    for (const c of wsConns) {
      if (expectedJsonlPath !== c.currentJsonlPath) {
        if (c.currentJsonlPath) {
          unsubscribeFromFile(c.ws, c.currentJsonlPath);
        }
        c.currentJsonlPath = expectedJsonlPath;
        await subscribeAndUpdateSummary(c.ws, expectedJsonlPath, sessionId, sessionName, provider);
      }
    }
  };

  // S5b2: both watches go through the agent side, each on one entry name, with content-free events. Each event, a
  // lost watch and the end of arming (armed or refused) re-check the file, so a file made while a watch arms is not
  // missed.
  const checkJsonl = async () => {
    if (stopped) return;
    const probe = await probeTranscript(expectedJsonlPath);
    if (stopped) return;
    if (probe.kind === 'present') await onJsonlFound();
    else if (probe.kind === 'absent') reportAbsent();
    else {
      reportFailure(probe.message);
      // A refused path never becomes readable by an event of its folder.
      if (probe.message === FORBIDDEN_PATH) finish();
    }
  };

  const watchProjectDir = () => {
    if (stopped) return;
    const handle = agentSide().watch({ path: projectDir, kind: 'dir', name: jsonlFilename }, {
      onChange: checkJsonl,
      onLost: checkJsonl,
    });
    dirWatcher = handle;
    handle.ready.then(checkJsonl, checkJsonl);
  };

  const projectsDir = path.dirname(projectDir);
  const onProjectDir = async () => {
    if (stopped || parentWatcher === null) return;
    const folder = await probeFolder(projectDir);
    if (stopped || parentWatcher === null) return;
    if (folder.kind !== 'present') {
      if (folder.kind === 'failed') reportFailure(folder.message);
      else reportAbsent();
      return;
    }
    parentWatcher.close();
    parentWatcher = null;
    await checkJsonl();
    watchProjectDir();
  };
  const watchProjectsDir = () => {
    if (stopped) return;
    const handle = agentSide().watch({ path: projectsDir, kind: 'dir', name: path.basename(projectDir) }, {
      onChange: onProjectDir,
      onLost: onProjectDir,
    });
    parentWatcher = handle;
    handle.ready.then(onProjectDir, onProjectDir);
  };

  /** No watch could be armed: the clients are told, and the wait ends, so a Retry (a new connect) starts another. */
  const giveUp = (message: TTimelineServerMessage) => {
    if (stopped) return;
    reportFailure(message);
    finish();
  };

  const start = async () => {
    await checkJsonl();
    if (stopped) return;
    const folder = await probeFolder(projectDir);
    if (folder.kind === 'failed') {
      giveUp(folder.message);
    } else if (folder.kind === 'present') {
      watchProjectDir();
    } else {
      // The agent side makes the folder; the watch starts when it exists (a stop before then starts none).
      await agentSide().files.mkdir(projectsDir, { recursive: true })
        .then(watchProjectsDir, (err) => giveUp(readFailedMessage(failureCode(err))));
    }
  };

  pendingJsonlWatchers.set(sessionName, { stop });
  void start().catch((err) => log.warn(`wait for a transcript failed: ${err instanceof Error ? err.message : err}`));
};

const cleanup = (conn: ITimelineConnection) => {
  if (conn.cleaned) return;
  conn.cleaned = true;

  clearInterval(conn.heartbeatTimer);
  if (conn.remoteTimer) clearInterval(conn.remoteTimer);
  connections.delete(conn.ws);

  if (conn.currentJsonlPath) {
    unsubscribeFromFile(conn.ws, conn.currentJsonlPath);
  }

  const wsKey = conn.sessionName;
  const hasOtherConn = getSessionConnections(conn.sessionName).length > 0;
  if (!hasOtherConn) {
    cancelJsonlWatcher(wsKey);
    const sw = sessionWatchers.get(wsKey);
    if (sw) {
      sw.stop();
      sessionWatchers.delete(wsKey);
    }
  }
};

/** A session's transcript: found, absent, or not known (a check that failed), which is never absent (S5b2-2d). */
type TResolvedTranscript = { kind: 'present'; jsonlPath: string } | Exclude<TProbe, { kind: 'present' }>;

const resolveJsonlPath = async (
  tmuxSession: string,
  sessionId: string,
  provider: IAgentProvider,
): Promise<TResolvedTranscript> => {
  const found = (jsonlPath: string | null | undefined): TResolvedTranscript => (jsonlPath ? { kind: 'present', jsonlPath } : { kind: 'absent' });
  try {
    if (provider.id === CODEX_PROVIDER_ID) return found((await findCodexSessionByIdOrFail(sessionId))?.jsonlPath);
    if (provider.id === GROK_PROVIDER_ID) return found((await findGrokSessionByIdOrFail(sessionId))?.jsonlPath);
  } catch (err) {
    return { kind: 'failed', message: readFailedMessage(failureCode(err)) };
  }
  if (provider.id === AGY_PROVIDER_ID) {
    return (await findAgySessionById(sessionId))?.jsonlPath ?? null;
  }

  const cwd = await getSessionCwd(tmuxSession);
  if (!cwd) return { kind: 'absent' };
  // S10: the id is one path segment here by its own check, not only because an earlier step rejected a non-UUID.
  if (!isSafeSegment(sessionId)) return { kind: 'absent' };
  const projectDir = cwdToProjectPath(cwd, tmuxSession);
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  const probe = await probeTranscript(jsonlPath);
  return probe.kind === 'present' ? { kind: 'present', jsonlPath } : probe;
};

export const handleResumeMessage = async (
  ws: WebSocket,
  conn: ITimelineConnection,
  payload: { sessionId: string; tmuxSession: string },
) => {
  const { sessionId } = payload;
  const tmuxSession = conn.sessionName;

  try {
    // A resume types this host's launch command; a remote tab's agent is launched by `tab create` only (ADR-0022).
    if (await sessionHostOf(tmuxSession)) {
      sendJson(ws, { type: 'timeline:resume-error', message: 'This tab runs on a remote host; resume is not available there. Close it and create a new remote tab.' });
      return;
    }
    const { isSafe, processName } = await checkTerminalProcess(tmuxSession);

    if (!isSafe) {
      sendJson(ws, {
        type: 'timeline:resume-blocked',
        reason: 'process-running',
        processName,
      });
      return;
    }

    const parsed = parseSessionName(tmuxSession);
    const launchPolicy = await resolveAgentLaunchPolicyForSession(tmuxSession);
    if (conn.provider.id === CODEX_PROVIDER_ID) {
      if (!parsed || !launchPolicy) throw new Error('Managed Codex tab not found');
      const prepared = await prepareCodexManagedLaunch(
        launchPolicy.workspaceId,
        launchPolicy.tabId,
        sessionId,
      );
      if (!prepared.ok) throw new Error(`Codex resume prepare failed: ${prepared.reason}`);
      const submitted = await submitCodexManagedLaunch(
        launchPolicy.workspaceId,
        launchPolicy.tabId,
        prepared.launch.generation,
      );
      if (!submitted.ok) throw new Error(`Codex resume submit failed: ${submitted.reason}`);
      const activated = await waitForCodexManagedLaunch(
        launchPolicy.workspaceId,
        launchPolicy.tabId,
        submitted.generation,
      );
      if (!activated.ok) throw new Error(`Codex resume confirmation failed: ${activated.reason}`);
      if (conn.currentJsonlPath) {
        unsubscribeFromFile(ws, conn.currentJsonlPath);
        conn.currentJsonlPath = null;
      }
      sendJson(ws, {
        type: 'timeline:resume-started',
        sessionId,
        jsonlPath: null,
      });
      return;
    }
    const submitResume = async () => {
      const resumeCmd = await conn.provider.buildResumeCommand(sessionId, {
        workspaceId: launchPolicy?.workspaceId ?? parsed?.wsId,
        ...launchPolicy?.options,
      });
      if (conn.currentJsonlPath) {
        unsubscribeFromFile(ws, conn.currentJsonlPath);
        conn.currentJsonlPath = null;
      }
      if (parsed) {
        await recordOrchestrationLaunch(parsed.wsId, parsed.tabId, tmuxSession);
        getStatusManager().markAgentLaunch(parsed.tabId, { resumeSessionId: sessionId });
      }
      await sendKeys(tmuxSession, resumeCmd);
      await updateTabAgentState(conn.sessionName, conn.provider, {
        sessionId,
        jsonlPath: null,
        summary: null,
        lastUserMessage: null,
      });

    };
    if (parsed) await withOrchestrationMappingRead(parsed.wsId, submitResume);
    else await submitResume();

    const transcript = await resolveJsonlPath(tmuxSession, sessionId, conn.provider);
    if (conn.cleaned) return;
    const jsonlPath = transcript.kind === 'present' ? transcript.jsonlPath : null;

    sendJson(ws, {
      type: 'timeline:resume-started',
      sessionId,
      jsonlPath,
    });

    if (jsonlPath) {
      if (conn.currentJsonlPath) {
        unsubscribeFromFile(ws, conn.currentJsonlPath);
      }
      conn.currentJsonlPath = jsonlPath;
      await subscribeAndUpdateSummary(ws, jsonlPath, sessionId, conn.sessionName, conn.provider);
    } else {
      // A path set while the check ran is on screen: no error and no empty init goes over it (#198 r1 (3)).
      if (!conn.currentJsonlPath) {
        if (transcript.kind === 'failed') sendJson(ws, transcript.message);
        else sendEmptyInit(ws, sessionId);
      }
      const cwd = await getSessionCwd(tmuxSession);
      if (cwd && !conn.cleaned) {
        watchForJsonlFile(conn.sessionName, sessionId, cwd, conn.provider);
      }
    }
  } catch (err) {
    sendJson(ws, {
      type: 'timeline:resume-error',
      message: err instanceof Error ? err.message : 'Error during resume',
    });
  }
};

/** How often an open timeline of a remote tab refreshes the tab's transcript copy. */
export const REMOTE_TIMELINE_REFRESH_MS = 5_000;

/**
 * The timeline of a remote tab (ADR-0022). Its Claude runs on another host, so the session is the one
 * its hook bound (remote-transcript.ts), and the file is the local copy. While a viewer is connected the
 * copy is refreshed every REMOTE_TIMELINE_REFRESH_MS; a change of the bound session moves the viewer.
 */
const handleRemoteTimelineConnection = async (ws: WebSocket, sessionName: string, provider: IAgentProvider) => {
  let lastHeartbeat = Date.now();
  const heartbeatTimer = setInterval(() => {
    if (Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT) {
      ws.close(1001, 'Heartbeat timeout');
      return;
    }
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, HEARTBEAT_INTERVAL);
  const conn: ITimelineConnection = { ws, sessionName, panePid: 0, provider, heartbeatTimer, lastHeartbeat, currentJsonlPath: null, cleaned: false };
  connections.set(ws, conn);
  ws.on('pong', () => { lastHeartbeat = Date.now(); conn.lastHeartbeat = lastHeartbeat; });
  ws.on('close', () => cleanup(conn));
  ws.on('error', (err) => {
    log.error(`websocket error: ${err.message}`);
    cleanup(conn);
  });
  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as { type?: string; jsonlPath?: string; sessionId?: string; tmuxSession?: string };
      if (msg.type === 'timeline:subscribe' && msg.jsonlPath) {
        const checked = await checkClientTranscript(msg.jsonlPath);
        if (!checked.ok) {
          sendJson(ws, checked.refusal);
          return;
        }
        if (conn.currentJsonlPath) unsubscribeFromFile(ws, conn.currentJsonlPath);
        conn.currentJsonlPath = msg.jsonlPath;
        await subscribeToFile(ws, msg.jsonlPath, undefined, conn.sessionName, conn.provider, checked.pin);
      } else if (msg.type === 'timeline:unsubscribe' && conn.currentJsonlPath) {
        unsubscribeFromFile(ws, conn.currentJsonlPath);
        conn.currentJsonlPath = null;
      } else if (msg.type === 'timeline:resume' && msg.sessionId && msg.tmuxSession) {
        // The resume handler answers a remote tab with its own refusal (resume is local only).
        await handleResumeMessage(ws, conn, { sessionId: msg.sessionId, tmuxSession: msg.tmuxSession });
      }
    } catch (err) {
      log.warn(`remote timeline message failed: ${err instanceof Error ? err.message : err}`);
    }
  });

  const follow = async (initial: boolean): Promise<void> => {
    await syncRemoteTranscript(sessionName).catch(() => false);
    if (conn.cleaned) return;
    const copy = await remoteTranscriptCopy(sessionName);
    if (conn.cleaned) return;
    if (!copy) {
      if (initial) sendEmptyInit(ws, '', true);
      return;
    }
    // A session is bound at its start, before Claude writes the file: wait for the copy to exist.
    const ready = existsSync(copy.jsonlPath);
    const changed = copy.jsonlPath !== conn.remoteBound;
    if (!changed && (conn.remoteLive || !ready)) return;
    conn.remoteBound = copy.jsonlPath;
    if (!ready) {
      conn.remoteLive = false;
      // The old session's file stops here: drop its watcher while the new one is not written yet.
      if (conn.currentJsonlPath) unsubscribeFromFile(ws, conn.currentJsonlPath);
      conn.currentJsonlPath = null;
      if (initial) sendEmptyInit(ws, copy.sessionId, true);
      else sendJson(ws, { type: 'timeline:session-changed', newSessionId: copy.sessionId, reason: 'session-waiting' });
      return;
    }
    if (conn.currentJsonlPath) unsubscribeFromFile(ws, conn.currentJsonlPath);
    conn.currentJsonlPath = copy.jsonlPath;
    conn.remoteLive = true;
    // The same session's file appearing is not a new session: the init alone shows it.
    if (!initial && changed) sendJson(ws, { type: 'timeline:session-changed', newSessionId: copy.sessionId, reason: 'new-session-started' });
    await subscribeAndUpdateSummary(ws, copy.jsonlPath, copy.sessionId, sessionName, provider);
  };

  await follow(true);
  if (conn.cleaned) return;
  conn.remoteTimer = setInterval(() => {
    void follow(false).catch((err) => log.warn(`remote timeline refresh failed: ${err instanceof Error ? err.message : err}`));
  }, REMOTE_TIMELINE_REFRESH_MS);
};

/** The session that a hook named for the running codex or grok of this tab, from the status manager. */
const hookSessionOf = (sessionName: string, provider: IAgentProvider): { sessionId: string; jsonlPath: string | null } | null =>
  provider.id === CODEX_PROVIDER_ID || provider.id === GROK_PROVIDER_ID
    ? getStatusManager().hookSessionFor(sessionName, provider.id)
    : null;

/**
 * A detect that finds a running codex or grok, with the session that its last hook named in place of the session of its
 * arguments, which name only the session that the agent started with (later_connect_hook_session). The record lives in
 * the status manager's memory: after a server restart there is none, and the detect stands.
 */
const withHookSession = (info: ISessionInfo, sessionName: string, provider: IAgentProvider): ISessionInfo => {
  if (info.status !== 'running') return info;
  const hook = hookSessionOf(sessionName, provider);
  if (!hook || (hook.sessionId === info.sessionId && (hook.jsonlPath === null || hook.jsonlPath === info.jsonlPath))) return info;
  // The detect's transcript and its unread answer belong to the arguments' session.
  return { ...info, sessionId: hook.sessionId, jsonlPath: hook.jsonlPath, unread: undefined };
};

/** The watch option that seeds a codex or grok watch with the hook's session. */
const hookSessionOption = (sessionName: string, provider: IAgentProvider): { hookSession?: { sessionId: string; jsonlPath: string | null } } => {
  const hook = hookSessionOf(sessionName, provider);
  return hook ? { hookSession: hook } : {};
};

/** The tab's session after a connect: one from a hook is written only when the stored one differs. */
const bindConnectSession = async (sessionName: string, provider: IAgentProvider, sessionId: string, fromHook: boolean): Promise<void> => {
  if (fromHook && getStatusManager().agentSessionIdForTmuxSession(sessionName) === sessionId) return;
  await updateTabAgentSessionId(sessionName, provider, sessionId).catch(() => {});
};

export const handleTimelineConnection = async (ws: WebSocket, request: IncomingMessage) => {
  if (connections.size >= MAX_CONNECTIONS) {
    ws.close(1013, 'Too many connections');
    return;
  }

  const url = new URL(request.url || '', 'http://localhost');
  const sessionName = url.searchParams.get('session') ?? '';

  if (!sessionName) {
    ws.close(1008, 'Missing session parameter');
    return;
  }

  const panelType = url.searchParams.get('panelType') ?? 'claude-code';
  const provider = getProviderByPanelType(panelType);
  if (!provider) {
    ws.close(1008, 'Unknown panel type');
    return;
  }

  // A remote tab's pane is on its host, so no local pane pid exists: read its transcript copy (ADR-0022).
  if (await sessionHostOf(sessionName)) {
    await handleRemoteTimelineConnection(ws, sessionName, provider);
    return;
  }

  const panePid = await getSessionPanePid(sessionName);
  if (!panePid) {
    sendEmptyInit(ws);
    ws.close(1000, 'Cannot resolve pane pid');
    return;
  }

  let lastHeartbeat = Date.now();

  const heartbeatTimer = setInterval(() => {
    if (Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT) {
      ws.close(1001, 'Heartbeat timeout');
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL);

  const conn: ITimelineConnection = {
    ws,
    sessionName,
    panePid,
    provider,
    heartbeatTimer,
    lastHeartbeat,
    currentJsonlPath: null,
    cleaned: false,
  };

  connections.set(ws, conn);

  ws.on('pong', () => {
    lastHeartbeat = Date.now();
    conn.lastHeartbeat = lastHeartbeat;
  });

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'timeline:subscribe' && msg.jsonlPath) {
        const checked = await checkClientTranscript(msg.jsonlPath);
        if (!checked.ok) {
          sendJson(ws, checked.refusal);
          return;
        }
        if (conn.currentJsonlPath) {
          unsubscribeFromFile(ws, conn.currentJsonlPath);
        }
        conn.currentJsonlPath = msg.jsonlPath;
        await subscribeToFile(ws, msg.jsonlPath, undefined, conn.sessionName, conn.provider, checked.pin);
      } else if (msg.type === 'timeline:unsubscribe') {
        if (conn.currentJsonlPath) {
          unsubscribeFromFile(ws, conn.currentJsonlPath);
          conn.currentJsonlPath = null;
        }
      } else if (msg.type === 'timeline:resume' && msg.sessionId && msg.tmuxSession) {
        if (!conn.provider.isValidSessionId(msg.sessionId)) {
          sendJson(ws, { type: 'timeline:resume-error', message: 'Invalid session ID format' });
        } else {
          await handleResumeMessage(ws, conn, {
            sessionId: msg.sessionId,
            tmuxSession: msg.tmuxSession,
          });
        }
      }
    } catch (err) {
      log.error(`message handler error: ${err instanceof Error ? err.message : err}`);
    }
  });

  ws.on('close', () => cleanup(conn));
  ws.on('error', (err) => {
    log.error(`websocket error: ${err.message}`);
    cleanup(conn);
  });

  const hintSessionId = url.searchParams.get('agentSessionId') ?? url.searchParams.get('claudeSessionId');
  const detected = await provider.detectActiveSession(panePid);
  // A running codex or grok shows the session that its last hook named (later_connect_hook_session).
  const sessionInfo = withHookSession(detected, sessionName, provider);
  const bindSession = (id: string) => bindConnectSession(sessionName, provider, id, sessionInfo !== detected);

  if (conn.cleaned) return;

  if (sessionInfo.status === 'not-installed') {
    sendJson(ws, { type: 'timeline:error', code: 'not-installed', message: `${provider.displayName} is not installed` });
    sendEmptyInit(ws);
    return;
  }

  // Check if agent process is running in pane before PID file is created
  const startState = sessionInfo.status === 'not-running' && !hintSessionId ? await provider.agentRunState(panePid) : null;
  const isAgentStarting = startState === 'running';

  if (sessionInfo.status === 'running') {
    sendJson(ws, {
      type: 'timeline:session-changed',
      newSessionId: sessionInfo.sessionId ?? '',
      reason: 'session-waiting',
    });
  } else if (isAgentStarting) {
    sendJson(ws, {
      type: 'timeline:session-changed',
      newSessionId: '',
      reason: 'session-waiting',
    });
  }

  const effectiveSessionId = sessionInfo.sessionId ?? hintSessionId;
  // The session whose transcript lookup failed at this connect, with the code: its watch looks again (below).
  let unreadLookup: { sessionId: string; readCode: string } | null = null;

  if (sessionInfo.jsonlPath) {
    conn.currentJsonlPath = sessionInfo.jsonlPath;
    if (sessionInfo.sessionId) {
      await bindSession(sessionInfo.sessionId);
    }
    await subscribeAndUpdateSummary(ws, sessionInfo.jsonlPath, sessionInfo.sessionId ?? undefined, conn.sessionName, provider);
  } else if (effectiveSessionId) {
    if (sessionInfo.sessionId) {
      await bindSession(sessionInfo.sessionId);
    }
    const transcript = await resolveJsonlPath(sessionName, effectiveSessionId, provider);
    if (conn.cleaned) return;
    if (conn.currentJsonlPath) {
      // The client subscribed while the check ran: its transcript stays on screen (#198 r1 (3)).
    } else if (transcript.kind === 'present') {
      conn.currentJsonlPath = transcript.jsonlPath;
      await subscribeAndUpdateSummary(ws, transcript.jsonlPath, effectiveSessionId, conn.sessionName, provider);
    } else if (transcript.kind === 'failed') {
      sendJson(ws, transcript.message);
      const { message } = transcript;
      if (message.type === 'timeline:error' && message.code === READ_FAILED && message.readCode) {
        unreadLookup = { sessionId: effectiveSessionId, readCode: message.readCode };
      }
    } else {
      sendEmptyInit(ws, effectiveSessionId);
    }
  } else if (sessionInfo.status === 'unknown' || startState === 'unknown') {
    // S5b2-2d: the agent side could not read the session store or the pane's processes, so the session is unknown:
    // read-failed with Retry, never an empty init (later_timeline_empty_on_error).
    sendJson(ws, readFailedMessage('unreadable'));
  } else if (!isAgentStarting) {
    sendEmptyInit(ws, '', sessionInfo.status === 'running');
  }

  if (conn.cleaned) return;

  // Watch for new sessions — shared per session key
  const wsKey = sessionName;
  /** The watch's report of the session, to every client of this pane. */
  const onSessionChange = async (newInfo: ISessionInfo) => {
    const wsConns = getSessionConnections(sessionName);

    for (const c of wsConns) {
      if (newInfo.jsonlPath && newInfo.jsonlPath !== c.currentJsonlPath) {
        cancelJsonlWatcher(sessionName);
        if (c.currentJsonlPath) {
          unsubscribeFromFile(c.ws, c.currentJsonlPath);
        }
        c.currentJsonlPath = newInfo.jsonlPath;

        if (newInfo.sessionId) {
          await updateTabAgentSessionId(sessionName, provider, newInfo.sessionId).catch(() => {});
        }

        sendJson(c.ws, {
          type: 'timeline:session-changed',
          newSessionId: newInfo.sessionId ?? '',
          reason: 'new-session-started',
        });

        await subscribeAndUpdateSummary(c.ws, newInfo.jsonlPath, newInfo.sessionId ?? undefined, sessionName, provider);
      } else if (!newInfo.jsonlPath && newInfo.status === 'not-running') {
        cancelJsonlWatcher(sessionName);
        if (c.currentJsonlPath) {
          unsubscribeFromFile(c.ws, c.currentJsonlPath);
          c.currentJsonlPath = null;
        }
        await updateTabAgentSessionId(sessionName, provider, null).catch(() => {});
        await updateTabAgentSummary(sessionName, provider, null).catch(() => {});
        sendJson(c.ws, {
          type: 'timeline:session-changed',
          newSessionId: '',
          reason: 'session-ended',
        });
      }
    }

    if (newInfo.status === 'running' && !newInfo.jsonlPath) {
      if (newInfo.sessionId) {
        await updateTabAgentSessionId(sessionName, provider, newInfo.sessionId).catch(() => {});
      }
      if (newInfo.unread !== undefined) {
        // The session's transcript could not be read at this poll (#197 r1 (2), r2 (3)): a client keeps the one it
        // follows when it is this session's; any other client is told, once: a client that already shows read-failed
        // and follows no transcript gets nothing new. The watch looks again at each poll.
        for (const c of wsConns) {
          if (c.currentJsonlPath) {
            if (newInfo.sessionId && provider.sessionIdFromJsonlPath(c.currentJsonlPath) === newInfo.sessionId) continue;
            unsubscribeFromFile(c.ws, c.currentJsonlPath);
            c.currentJsonlPath = null;
          } else if (showsReadFailed.has(c.ws)) {
            continue;
          }
          sendJson(c.ws, readFailedMessage(newInfo.unread));
        }
        return;
      }
      for (const c of wsConns) {
        if (c.currentJsonlPath) {
          // The provider names the session of a transcript path: a codex rollout or a grok updates file is not named
          // after its session alone (#221 r2 (1)).
          if (newInfo.sessionId && provider.sessionIdFromJsonlPath(c.currentJsonlPath) !== newInfo.sessionId) {
            unsubscribeFromFile(c.ws, c.currentJsonlPath);
            c.currentJsonlPath = null;
          } else {
            continue;
          }
        }
        // The lookup read and found no transcript yet: a client still told read-failed (its own connect's lookup, or an
        // earlier poll) gets the empty init of this session, as a connect that read gives (#197 r2 ruling 2).
        if (showsReadFailed.has(c.ws)) {
          sendEmptyInit(c.ws, newInfo.sessionId ?? '');
          continue;
        }
        if (pendingJsonlWatchers.has(sessionName)) continue;
        sendJson(c.ws, {
          type: 'timeline:session-changed',
          newSessionId: newInfo.sessionId ?? '',
          reason: 'session-waiting',
        });
      }
      if (newInfo.sessionId && newInfo.cwd) {
        const hasActiveSubscription = wsConns.some((c) => c.currentJsonlPath !== null);
        if (!hasActiveSubscription && wsConns.length > 0) {
          cancelJsonlWatcher(sessionName);
          watchForJsonlFile(sessionName, newInfo.sessionId, newInfo.cwd, provider);
        }
      }
    }
  };
  const createsWatch = !sessionWatchers.has(wsKey);
  if (createsWatch) {
    // The baseline is the connect's own detect, for every provider. An agent that starts is what the client shows (it
    // was told session-waiting), so its end before any hook is an end (#214 r1 (5), r2 (1)).
    const sw = provider.watchSessions(panePid, onSessionChange, {
      skipInitial: true, tmuxSession: sessionName, baseline: detected, callerShowsRunning: isAgentStarting,
      // Read with no await before the watch starts, so a later hook reaches the watch's own listener. Only for an agent
      // that the detect found running: no hook session stands for an agent that is not seen.
      ...(detected.status === 'running' ? hookSessionOption(sessionName, provider) : {}),
    });
    sessionWatchers.set(wsKey, sw);
  }
  // A read-failed from this connect's own lookup: the watch, new or shared, looks the session up again at its next poll,
  // so the error does not outlive the fault (#197 r2 ruling 2). A refusal (forbidden-path) is not asked again.
  if (unreadLookup) sessionWatchers.get(wsKey)?.lookAgain?.(unreadLookup.sessionId, unreadLookup.readCode);

  // A hook that came during this connect's awaits, before the watch that this connect starts: that watch never heard it,
  // and the connect shows what it read before. The record is read once more here; when it names another session, or a
  // transcript the client does not follow, the watch's change path runs once. A session with no transcript path yet is
  // looked up at the next poll of the watch (codex and grok). A shared watch heard the hook live and moved every client.
  let movedByHook = false;
  if (createsWatch && detected.status === 'running') {
    const hook = hookSessionOf(sessionName, provider);
    if (hook && (hook.sessionId !== sessionInfo.sessionId || (hook.jsonlPath !== null && hook.jsonlPath !== conn.currentJsonlPath))) {
      movedByHook = hook.sessionId !== sessionInfo.sessionId;
      await onSessionChange({ status: 'running', sessionId: hook.sessionId, jsonlPath: hook.jsonlPath, pid: null, startedAt: null, cwd: null });
      if (conn.cleaned) return;
      if (hook.jsonlPath === null) sessionWatchers.get(wsKey)?.lookAgain?.(hook.sessionId, 'unresolved');
    }
  }

  // grok resolves its transcript from the session store rather than from the
  // cwd-encoded project dir this watcher expects, so it never enters here.
  // Not for a session that the re-read above replaced: its file appearing would move the clients back (#221 r2 (3)).
  if (
    provider.id !== GROK_PROVIDER_ID
    && provider.id !== AGY_PROVIDER_ID
    && !movedByHook
    && sessionInfo.status === 'running'
    && !sessionInfo.jsonlPath
    && sessionInfo.sessionId
    && sessionInfo.cwd
  ) {
    watchForJsonlFile(sessionName, sessionInfo.sessionId, sessionInfo.cwd, provider);
  }

  // Race condition mitigation for isAgentStarting:
  // If PID file is created between detectActiveSession and agentRunState,
  // initial detection misses it and watchSessions won't fire for an existing file.
  // Re-check after watcher setup to cover this gap.
  if (isAgentStarting) {
    const recheckDetected = await provider.detectActiveSession(panePid);
    if (conn.cleaned) return;
    // An agent that starts now names its own session when its arguments name one; the record serves only a detect that
    // names none (an early SessionStart, gap 2).
    const recheckInfo = recheckDetected.sessionId ? recheckDetected : withHookSession(recheckDetected, sessionName, provider);

    if (recheckInfo.status === 'running' && recheckInfo.sessionId && !conn.currentJsonlPath) {
      await bindConnectSession(sessionName, provider, recheckInfo.sessionId, recheckInfo !== recheckDetected);

      if (recheckInfo.jsonlPath) {
        conn.currentJsonlPath = recheckInfo.jsonlPath;
        sendJson(ws, {
          type: 'timeline:session-changed',
          newSessionId: recheckInfo.sessionId,
          reason: 'new-session-started',
        });
        await subscribeAndUpdateSummary(ws, recheckInfo.jsonlPath, recheckInfo.sessionId, sessionName, provider);
      } else if (recheckInfo.cwd) {
        sendJson(ws, {
          type: 'timeline:session-changed',
          newSessionId: recheckInfo.sessionId,
          reason: 'session-waiting',
        });
        sendEmptyInit(ws, recheckInfo.sessionId, true);
        watchForJsonlFile(sessionName, recheckInfo.sessionId, recheckInfo.cwd, provider);
      }
    } else if (recheckInfo.status === 'unknown') {
      sendJson(ws, readFailedMessage('unreadable'));
    } else {
      sendEmptyInit(ws, '', true);
    }
  }
};

export const gracefulTimelineShutdown = () => {
  for (const [, conn] of connections) {
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.close(1001, 'Server shutting down');
    }
    cleanup(conn);
  }
  for (const [, sw] of sessionWatchers) {
    sw.stop();
  }
  sessionWatchers.clear();
  for (const [name] of pendingJsonlWatchers) {
    cancelJsonlWatcher(name);
  }
  for (const [jsonlPath] of fileWatchers) {
    removeFileWatcher(jsonlPath);
  }
};
