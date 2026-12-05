import { createHash, timingSafeEqual } from 'crypto';
import { agentSide } from '@/lib/agent-side';
import { listTooLargeCount } from '@/lib/agent-side/file-grammar';
import { AGENT_LIST_MAX_ENTRIES, type IAgentDirEntry } from '@/lib/agent-side/types';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { HOOK_AUTH_FP_PREFIX, HOOK_SPOOL_DIRNAME, HOOK_SPOOL_DROPPED_FILENAME } from '@/lib/hook-scripts';
import { HOOK_FLOORS_FILENAME } from '@/lib/hook-floors';
import type { IHookDelivery } from '@/lib/hook-dispatch';
import { agentHome } from '@/lib/homes';
import { tabTokensOfSession } from '@/lib/tab-token';
import { localHookSession } from '@/lib/hook-session';

const log = createLogger('hook-spool');

export const HOOK_SPOOL_DIR = path.join(agentHome(), '.purplemux', HOOK_SPOOL_DIRNAME);
export const HOOK_SPOOL_BAD_DIRNAME = 'bad';
export const HOOK_SPOOL_MAX_FILES = 10_000;
/**
 * A spooled event older than this is dropped unreplayed (ADR-0020). A restart
 * gap is seconds to minutes; an older file may predate events that a server
 * without the spool applied live, and the poll and `resolveUnknown` recover the
 * state of a long outage from the process and the transcript instead.
 */
export const HOOK_REPLAY_WINDOW_MS = 60 * 60 * 1000;
/** `bad/` entries are evidence for a week, then pruned. */
export const HOOK_SPOOL_BAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A hook's temporary file this old belongs to a hook that died before its rename. */
export const HOOK_SPOOL_TMP_MAX_AGE_MS = 10 * 60 * 1000;
/**
 * The longest one replayed event may take (ADR-0020). A replay is in-memory
 * work plus a layout read, milliseconds; one that has not finished by then
 * moves to `bad/` and the drain goes on, so N events that hang cost at most
 * N times this.
 */
export const HOOK_REPLAY_EVENT_TIMEOUT_MS = 5_000;
/**
 * The bound for a REMOTE tab's replayed event (PMUX-REMOTE-RESILIENCE fix 4). Its replay first brings the
 * tab's transcript copy up to date over ssh (ADR-0022): one bounded read of 10 s, more for a large backlog.
 * At 5 s a slow host timed events out, and the drain went on to their session's later events, so the late
 * apply landed under the tab's floor: history only, as if dropped.
 */
export const HOOK_REPLAY_REMOTE_EVENT_TIMEOUT_MS = 30_000;
/**
 * How long a session's later events wait for its abandoned replay (review r1): past this, a replay that never
 * settles no longer holds them, and one log line says so.
 */
export const HOOK_REPLAY_INFLIGHT_MAX_MS = 10 * 60_000;
/** Session → when its abandoned replay timed out; cleared when that replay settles. Shared by every drain. */
const abandonedReplays = new Map<string, number>();
/** Files replayed between two yields to the event loop. */
const DRAIN_BATCH = 50;

/** One event a hook script could not deliver (`spool_hook` in `hook-scripts.ts`). */
export interface ISpooledHook {
  at: number;
  session: string;
  query: string;
  body: unknown;
  /** The hook kept only the metadata: the body was over the spool's size limit. */
  bodyDropped: boolean;
  bodyLength: number | null;
  /** A remote hook's event: when this server pulled it from the host's spool (`remote-spool.ts`). */
  pulledAt: number | null;
  /**
   * Why the hook spooled the event instead of a delivered POST (PMUX-STUCK-BUSY): `no-url`, `no-token`, `no-curl`, or
   * `<curl exit>:<http code>` (e.g. `7:000`, `0:503`, `28:000`). Null for an entry a hook without the field wrote.
   */
  why: string | null;
  /**
   * For an event the hook route refused on its token (a 401 or 403 reason) only: `hookAuthFingerprint` of the token the
   * hook sent (later_drain_preboot_auth). Never the token. Null when the hook wrote none (an older script, or no
   * sha256sum or shasum on the host).
   */
  fp: string | null;
}

const SPOOL_WHY = /^[a-z0-9:-]{1,32}$/;
const SPOOL_FP = /^[0-9a-f]{32}$/;
/** A spool reason that says the hook route answered and refused the token: replayed only by `refusedOutcome`. */
const REFUSED_ON_AUTH = /^0:40[13]$/;

/** The fingerprint a hook writes for the token it sent: the first 32 hex characters of SHA-256 over the prefix and it. */
export const hookAuthFingerprint = (token: string): string =>
  createHash('sha256').update(`${HOOK_AUTH_FP_PREFIX}${token}`).digest('hex').slice(0, 32);

/** Whether a fingerprint is one of the tokens this server accepts now for the session (the hook route's tab rule). */
const fingerprintValidNow = (session: string, fp: string): boolean =>
  tabTokensOfSession(session).some((token) => timingSafeEqual(Buffer.from(hookAuthFingerprint(token)), Buffer.from(fp)));

/** When this server process started: an event refused before it was refused by an older server. */
const SERVER_BOOT_AT = Date.now() - Math.round(process.uptime() * 1000);

/** What the drain does with an event the hook route refused on its token: replay it, or why not. */
export type TRefusedOutcome = 'replay' | 'after-boot' | 'no-fp' | 'not-valid-now';

/**
 * An event the hook route refused on its token is replayed only when an older server refused it (later_drain_preboot_auth):
 * it was spooled before this server's boot, and the token it carried is valid now for the session the event applies to
 * (its fingerprint is one of that session's tab tokens). That is a release pair whose hook route scoped the tab token
 * differently: deploy-live installs the new scripts before the stop (ADR-0020 decision 5), and the old server refused the
 * new scripts' tab token. The session the event applies to is the one its query and body name, as the route reads them
 * (`localHookSession`), and it must be the file's (#235 r1 (1)). Every other refusal stays unreplayed: one this server
 * made, a token for another session, an unknown token, the host token, or an entry with no fingerprint.
 */
export const refusedOutcome = (
  spooled: Pick<ISpooledHook, 'at' | 'session' | 'fp' | 'query' | 'body'>,
  bootAt: number,
  validNow: (session: string, fp: string) => boolean,
): TRefusedOutcome => {
  if (spooled.at >= bootAt) return 'after-boot';
  if (spooled.fp === null) return 'no-fp';
  if (localHookSession(spooledHookQuery(spooled.query), spooled.body) !== spooled.session) return 'not-valid-now';
  return validNow(spooled.session, spooled.fp) ? 'replay' : 'not-valid-now';
};
const KNOWN_CURL_EXITS = new Set(['3', '5', '6', '7', '28', '35', '52', '56', '60', '127']);

/**
 * The spool reason as the drain counts it: a fixed set, so a count line stays bounded whatever a hook wrote.
 * `no-url` / `no-token` / `no-curl`; `http-3xx` / `http-4xx` / `http-5xx` / `http-none` for curl exit 0;
 * `curl-<exit>` for a named curl exit; `curl-other`; `unknown` (no field); `other`.
 */
export const spoolReasonClass = (why: string | null): string => {
  if (why === null) return 'unknown';
  if (why === 'no-url' || why === 'no-token' || why === 'no-curl') return why;
  const m = /^(\d{1,3}):(\d{0,3})$/.exec(why);
  if (!m) return 'other';
  if (m[1] !== '0') return KNOWN_CURL_EXITS.has(m[1]) ? `curl-${m[1]}` : 'curl-other';
  return /^[345]\d\d$/.test(m[2]) ? `http-${m[2][0]}xx` : 'http-none';
};

export interface IHookSpoolDrainResult {
  applied: number;
  bad: number;
  /** Dispatched, but not finished within the per-event bound: moved to `bad/`, and counted in `bad` too. */
  timedOut: number;
  /** Left in the spool for the next drain: a later event of a session whose replay timed out in this drain. */
  deferred: number;
  /** Past the replay window or over the file bound: deleted, never dispatched. */
  dropped: number;
  /** Written without its body (too large): deleted, never dispatched. */
  metadataOnly: number;
  /**
   * Spooled because the hook route refused it on its token (curl exit 0 with 401 or 403: the token-file gate at
   * block, or a tab token posting for another tab's session): deleted, never dispatched. A replay would apply what the
   * route refused. An entry without a spool reason (a hook script older than the reason) is replayed as before.
   */
  refused: number;
  /**
   * Refused on its token by an older server, before this server's boot, with a token valid now for the session it
   * applies to (`refusedOutcome`), and applied: counted here and in `applied`. One dropped on the way (its body, a
   * timeout) is not counted (#235 r1 (2)).
   */
  refusedReplayed: number;
  prunedBad: number;
  prunedTmp: number;
}

export interface IHookSpoolDrainOptions {
  dir?: string;
  now?: number;
  maxFiles?: number;
  maxAgeMs?: number;
  eventTimeoutMs?: number;
  remoteEventTimeoutMs?: number;
  /** When this server started (default: the process's start). */
  bootAt?: number;
  /** Whether a token fingerprint is valid for a session now (default: this server's tab tokens). */
  validNow?: (session: string, fp: string) => boolean;
}

const SPOOL_FILE = /^(\d{1,16})-(r?)[^/]*\.json$/;

export const parseSpooledHook = (text: string): ISpooledHook | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { at, session, query, body, bodyDropped, bodyLength, pulledAt, why, fp } = raw as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return null;
  if (typeof session !== 'string' || typeof query !== 'string' || !('body' in raw)) return null;
  return {
    at,
    session,
    query,
    body,
    bodyDropped: bodyDropped === true,
    bodyLength: typeof bodyLength === 'number' ? bodyLength : null,
    pulledAt: typeof pulledAt === 'number' && Number.isSafeInteger(pulledAt) && pulledAt > 0 ? pulledAt : null,
    why: typeof why === 'string' && SPOOL_WHY.test(why) ? why : null,
    fp: typeof fp === 'string' && SPOOL_FP.test(fp) ? fp : null,
  };
};

export const spooledHookQuery = (query: string): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(query));

interface ISpoolEntry {
  name: string;
  at: number;
  /** Pulled from a remote host's spool (`<at>-r<pid>-<rand>.json`): its age is judged from the pull, after parse. */
  remote: boolean;
}

interface ISpoolListing {
  entries: ISpoolEntry[];
  unnamed: string[];
  temporaries: string[];
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

const listSpool = async (dir: string): Promise<ISpoolListing> => {
  let dirents: IAgentDirEntry[];
  try {
    dirents = await agentSide().files.list(dir);
  } catch (err) {
    if (isMissing(err)) return { entries: [], unnamed: [], temporaries: [] };
    throw err;
  }
  const listing: ISpoolListing = { entries: [], unnamed: [], temporaries: [] };
  for (const dirent of dirents) {
    if (dirent.kind !== 'file') continue;
    // The server's own floors file (ADR-0020) and the hooks' drop marker are neither events nor temporaries.
    if (dirent.name === HOOK_FLOORS_FILENAME || dirent.name === HOOK_SPOOL_DROPPED_FILENAME) continue;
    // Other dot files are temporaries, still being written or orphaned.
    if (dirent.name.startsWith('.')) {
      listing.temporaries.push(dirent.name);
      continue;
    }
    const match = SPOOL_FILE.exec(dirent.name);
    if (match) listing.entries.push({ name: dirent.name, at: Number(match[1]), remote: match[2] === 'r' });
    else listing.unnamed.push(dirent.name);
  }
  listing.entries.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return listing;
};

/**
 * The events the hooks did not write past their spool bound (HOOK_SPOOL_WRITER_MAX): the drop marker's size, logged
 * once, and the marker removed. A hook that marks between the stat and the rm loses its count; the drop is still logged.
 */
const takeWriterDropped = async (dir: string): Promise<number> => {
  const marker = path.join(dir, HOOK_SPOOL_DROPPED_FILENAME);
  let count: number;
  try {
    const stat = await agentSide().files.stat(marker);
    if (stat.kind !== 'file') return 0;
    count = stat.size;
  } catch (err) {
    if (isMissing(err)) return 0;
    throw err;
  }
  await agentSide().files.rm(marker, { force: true });
  if (count > 0) log.warn({ dropped: count }, `hook spool: the hooks dropped ${count} events at the spool bound, unwritten`);
  return count;
};

/**
 * Moves a spool file to `bad/`; returns whether it moved. A file already gone (another remover took it while the drain
 * held its name) is skipped with a log line, never a failed drain: one file, not the whole spool.
 */
const quarantine = async (dir: string, name: string, reason: string): Promise<boolean> => {
  const badDir = path.join(dir, HOOK_SPOOL_BAD_DIRNAME);
  await agentSide().files.mkdir(badDir, { recursive: true, mode: 0o700 });
  try {
    await agentSide().files.rename(path.join(dir, name), path.join(badDir, name));
  } catch (err) {
    if (!isMissing(err)) throw err;
    log.info({ file: name, reason }, `spooled hook event gone before its move to ${HOOK_SPOOL_BAD_DIRNAME}/: ${reason}`);
    return false;
  }
  log.warn({ file: name, reason }, `spooled hook event moved to ${HOOK_SPOOL_BAD_DIRNAME}/: ${reason}`);
  return true;
};

/** Remove every entry of `dir` whose mtime is older than `maxAgeMs`; returns how many. */
const pruneOlderThan = async (dir: string, names: string[], now: number, maxAgeMs: number): Promise<number> => {
  let pruned = 0;
  for (const name of names) {
    const target = path.join(dir, name);
    try {
      const stat = await agentSide().files.stat(target, { follow: false });
      if (now - stat.mtimeMs <= maxAgeMs) continue;
      await agentSide().files.rm(target, { recursive: true, force: true });
      pruned += 1;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return pruned;
};

/**
 * A folder past the list bound (S5c-2 review r2 (1)): no list can read it, so the drain would never shrink it. Every
 * event in a folder that large is stale. The folder is renamed aside, to one fixed name, and made again at once (0700,
 * as `quarantine` makes bad/), so a hook write after that lands in the new folder; a hook's temporary file made before
 * the rename goes with the old folder and is lost. Each file of `keep` moves back (the spool keeps the server's floors
 * file, r3 (2)); then one recursive rm, with no list, removes the old folder. A stop before that rm ends leaves the
 * aside folder; the next reset removes it first (r4). Returns how many entries went, as the refused list counted them,
 * with one log line.
 */
const resetOverflowed = async (folder: string, count: number, keep: readonly string[] = []): Promise<number> => {
  const { files } = agentSide();
  const aside = path.join(path.dirname(folder), `.${path.basename(folder)}.overflow`);
  await files.rm(aside, { recursive: true, force: true });
  await files.rename(folder, aside);
  await files.mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of keep) {
    await files.rename(path.join(aside, name), path.join(folder, name)).catch((err: unknown) => {
      if (!isMissing(err)) throw err;
    });
  }
  log.warn({ folder: path.basename(folder), dropped: count, max: AGENT_LIST_MAX_ENTRIES },
    `hook spool: ${path.basename(folder)}/ held ${count} entries, more than a list reads; dropped them all, unreplayed`);
  await files.rm(aside, { recursive: true, force: true });
  return count;
};

/** `bad/` pruned by age; a `bad/` past the list bound is reset. */
const pruneBad = async (dir: string, now: number): Promise<{ pruned: number; dropped: number }> => {
  const badDir = path.join(dir, HOOK_SPOOL_BAD_DIRNAME);
  let names: string[];
  try {
    names = (await agentSide().files.list(badDir)).map((entry) => entry.name);
  } catch (err) {
    if (isMissing(err)) return { pruned: 0, dropped: 0 };
    const count = listTooLargeCount(err);
    if (count === null) throw err;
    return { pruned: 0, dropped: await resetOverflowed(badDir, count) };
  }
  return { pruned: await pruneOlderThan(badDir, names, now, HOOK_SPOOL_BAD_MAX_AGE_MS), dropped: 0 };
};

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

const replayStillRunning = (session: string, now: number): boolean => {
  const since = abandonedReplays.get(session);
  if (since === undefined) return false;
  if (now - since <= HOOK_REPLAY_INFLIGHT_MAX_MS) return true;
  abandonedReplays.delete(session);
  log.warn({ session, sinceMs: now - since }, 'an abandoned replay never settled: its session\'s later events replay again');
  return false;
};

type TReplayOutcome = { kind: 'applied' } | { kind: 'threw'; err: unknown } | { kind: 'timed-out'; late: (quarantined: Promise<unknown>, onSettled: () => void) => void };

/**
 * Run one replay, bounded. A replay that has not settled within `timeoutMs` is
 * abandoned, never cancelled. Its file moves to `bad/`; when it settles later
 * one log line says how, and when, with the file's name. One that applied
 * leaves `bad/` again (PMUX-REMOTE-RESILIENCE fix 4): it is no bad event, and
 * an operator who re-injects a `bad/` file would apply it twice. One that
 * failed stays there. A late state change is ordered against the tab's floor
 * like any replay.
 */
const replayBounded = async (run: () => Promise<unknown>, timeoutMs: number, file: string, badPath: string): Promise<TReplayOutcome> => {
  let timer: NodeJS.Timeout | undefined;
  const startedAt = Date.now();
  const replay = Promise.resolve().then(run);
  const late = (quarantined: Promise<unknown>, onSettled: () => void) => {
    void replay.then(() => {}, () => {}).then(onSettled);
    replay.then(async () => {
      const afterMs = Date.now() - startedAt;
      // The move to bad/ ends first, so the removal never races it.
      await quarantined.catch(() => {});
      const removed = await agentSide().files.rm(badPath).then(() => true, () => false);
      log.warn({ file, afterMs, removedFromBad: removed }, `abandoned replay of ${file} applied at +${afterMs} ms; ${removed ? `its file is removed from ${HOOK_SPOOL_BAD_DIRNAME}/` : `its file was not in ${HOOK_SPOOL_BAD_DIRNAME}/`}`);
    }, (err: unknown) => {
      const afterMs = Date.now() - startedAt;
      log.warn({ file, afterMs, err }, `abandoned replay of ${file} failed at +${afterMs} ms; its file stays in ${HOOK_SPOOL_BAD_DIRNAME}/`);
    });
  };
  const timeout = new Promise<TReplayOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timed-out', late }), timeoutMs);
  });
  try {
    return await Promise.race([
      replay.then((): TReplayOutcome => ({ kind: 'applied' }), (err: unknown): TReplayOutcome => ({ kind: 'threw', err })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Replay the events hook scripts spooled while no server answered (ADR-0020).
 *
 * Oldest first, each through `apply` — the hook route's own dispatcher — with
 * its original time, and deleted once applied. A file that does not parse, or
 * whose replay throws, moves to `bad/` once and is never retried; so does one
 * whose replay has not finished within `eventTimeoutMs` (5 s; a remote tab's
 * `remoteEventTimeoutMs`, 30 s), and the drain goes on with the next file
 * of another session: that session's later files wait in the spool until the
 * abandoned replay settles (at most HOOK_REPLAY_INFLIGHT_MAX_MS), across drains. Files past
 * the replay window, then the oldest beyond `maxFiles`, are deleted without
 * dispatch, with one log line; so is a file whose body the hook dropped for
 * size. `bad/` entries older than 7 days and orphaned temporaries older than
 * 10 minutes are pruned. The drain yields to the event loop every 50 files,
 * so the server keeps answering while a large spool drains.
 */
export const drainHookSpool = async (
  apply: (delivery: IHookDelivery) => Promise<unknown>,
  options: IHookSpoolDrainOptions = {},
): Promise<IHookSpoolDrainResult> => {
  const dir = options.dir ?? HOOK_SPOOL_DIR;
  const now = options.now ?? Date.now();
  const maxFiles = options.maxFiles ?? HOOK_SPOOL_MAX_FILES;
  const maxAgeMs = options.maxAgeMs ?? HOOK_REPLAY_WINDOW_MS;
  const eventTimeoutMs = options.eventTimeoutMs ?? HOOK_REPLAY_EVENT_TIMEOUT_MS;
  const remoteEventTimeoutMs = options.remoteEventTimeoutMs ?? HOOK_REPLAY_REMOTE_EVENT_TIMEOUT_MS;
  const bootAt = options.bootAt ?? SERVER_BOOT_AT;
  const validNow = options.validNow ?? fingerprintValidNow;
  const result: IHookSpoolDrainResult = {
    applied: 0, bad: 0, timedOut: 0, deferred: 0, dropped: 0, metadataOnly: 0, refused: 0, refusedReplayed: 0, prunedBad: 0, prunedTmp: 0,
  };
  const refusedSessions = new Set<string>();
  const refusedKinds: Record<Exclude<TRefusedOutcome, 'replay'>, number> = { 'after-boot': 0, 'no-fp': 0, 'not-valid-now': 0 };
  const refusedReplayedSessions = new Set<string>();
  const deferredSessions = new Set<string>();

  let listing: ISpoolListing;
  try {
    listing = await listSpool(dir);
  } catch (err) {
    const count = listTooLargeCount(err);
    if (count === null) throw err;
    // The spool past the list bound: reset it (bad/ inside it goes too). Nothing is left to replay.
    result.dropped = await resetOverflowed(dir, count, [HOOK_FLOORS_FILENAME]);
    return result;
  }
  const { unnamed, temporaries } = listing;
  let { entries } = listing;
  const writerDropped = await takeWriterDropped(dir);
  result.dropped += writerDropped;
  if (writerDropped > 0) {
    // The hooks dropped the NEWEST events at their bound, so the local events left are a stale tail (#156 r1 (1)): a
    // replay would apply an old state as the current one (a dropped stop leaves a tab busy). None is replayed, as after a
    // long outage; the poll and resolveUnknown recover each tab. A pulled remote event has its own host's spool.
    const stale = entries.filter((entry) => !entry.remote);
    for (let at = 0; at < stale.length; at += 64) {
      await Promise.all(stale.slice(at, at + 64).map((entry) => agentSide().files.rm(path.join(dir, entry.name), { force: true })));
    }
    if (stale.length > 0) {
      log.warn({ dropped: stale.length, writerDropped }, `hook spool: dropped the ${stale.length} local events left after the hooks' drops, unreplayed (a stale tail)`);
    }
    result.dropped += stale.length;
    entries = entries.filter((entry) => entry.remote);
  }
  result.prunedTmp = await pruneOlderThan(dir, temporaries, now, HOOK_SPOOL_TMP_MAX_AGE_MS);
  const bad = await pruneBad(dir, now);
  result.prunedBad = bad.pruned;
  result.dropped += bad.dropped;
  if (result.prunedTmp > 0 || result.prunedBad > 0) {
    log.info({ prunedTmp: result.prunedTmp, prunedBad: result.prunedBad }, 'hook spool pruned');
  }
  for (const name of unnamed) {
    if (await quarantine(dir, name, 'name is not <epoch-ms>-<pid>-<rand>.json')) result.bad += 1;
  }
  if (entries.length === 0) return result;

  // A remote event reaches this spool only when a pull takes it, however late (an unreachable host backs off):
  // its age is judged from that pull, once the file is read, never from the remote hook's own clock.
  const fresh = entries.filter((entry) => entry.remote || now - entry.at <= maxAgeMs);
  const kept = fresh.slice(Math.max(0, fresh.length - maxFiles));
  const keptNames = new Set(kept.map((entry) => entry.name));
  const dropped = entries.filter((entry) => !keptNames.has(entry.name));
  if (dropped.length > 0) {
    for (const entry of dropped) await agentSide().files.rm(path.join(dir, entry.name), { force: true });
    result.dropped += dropped.length;
    log.warn(
      { dropped: dropped.length, expired: entries.length - fresh.length, oldestAt: dropped[0].at, maxFiles, maxAgeMs },
      `hook spool: dropped ${dropped.length} event(s) past the replay window or the file bound, unreplayed`,
    );
  }

  let droppedBodyLength = 0;
  /** Each dispatched entry's spool reason, counted by `spoolReasonClass` (PMUX-STUCK-BUSY). */
  const reasons: Record<string, number> = {};
  for (const [index, entry] of kept.entries()) {
    if (index > 0 && index % DRAIN_BATCH === 0) await yieldToEventLoop();
    const file = path.join(dir, entry.name);
    let text: string;
    try {
      text = await agentSide().files.read(file);
    } catch (err) {
      // Another drain (a second process on the same home) took it first.
      if (isMissing(err)) continue;
      throw err;
    }
    const spooled = parseSpooledHook(text);
    if (!spooled) {
      if (await quarantine(dir, entry.name, 'not a spooled hook event (JSON with at, session, query, body)')) result.bad += 1;
      continue;
    }
    if (entry.remote && now - (spooled.pulledAt ?? spooled.at) > maxAgeMs) {
      await agentSide().files.rm(file, { force: true });
      result.dropped += 1;
      log.warn({ file: entry.name, at: spooled.at, pulledAt: spooled.pulledAt, maxAgeMs }, 'hook spool: dropped a remote event pulled longer ago than the replay window, unreplayed');
      continue;
    }
    // An older server refused a token this server accepts: the event goes on to its replay, and counts only if applied.
    let refusedByOlder = false;
    if (spooled.why !== null && REFUSED_ON_AUTH.test(spooled.why)) {
      const outcome = refusedOutcome(spooled, bootAt, validNow);
      if (outcome !== 'replay') {
        await agentSide().files.rm(file, { force: true });
        result.refused += 1;
        refusedKinds[outcome] += 1;
        refusedSessions.add(spooled.session);
        continue;
      }
      refusedByOlder = true;
    }
    if (spooled.bodyDropped) {
      await agentSide().files.rm(file, { force: true });
      result.metadataOnly += 1;
      droppedBodyLength += spooled.bodyLength ?? 0;
      continue;
    }
    // The session's earlier event is still being applied, in this drain or since an earlier one: this one waits for
    // a later drain, so it does not land before it (and the late one does not land under this one's floor). The
    // wait ends at HOOK_REPLAY_INFLIGHT_MAX_MS: a replay that never settles holds the session no longer.
    if (deferredSessions.has(spooled.session) || replayStillRunning(spooled.session, now)) {
      deferredSessions.add(spooled.session);
      result.deferred += 1;
      continue;
    }
    // A hook clock ahead of the server's must not date an event in the future.
    const query = spooledHookQuery(spooled.query);
    const reason = spoolReasonClass(spooled.why);
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    // A stop is one per turn: each replayed one says why it spooled (PMUX-STUCK-BUSY), so a lost turn end can be traced.
    if (query.kind === 'stop' || query.event === 'stop') {
      log.info({ file: entry.name, session: spooled.session, at: spooled.at, pulledAt: spooled.pulledAt, why: spooled.why }, 'replaying a spooled stop');
    }
    const delivery = { query, body: spooled.body, replayedAt: Math.min(spooled.at, now) };
    const timeoutMs = query.remote ? remoteEventTimeoutMs : eventTimeoutMs;
    const badPath = path.join(dir, HOOK_SPOOL_BAD_DIRNAME, entry.name);
    const outcome = await replayBounded(() => apply(delivery), timeoutMs, entry.name, badPath);
    if (outcome.kind === 'threw') {
      const { err } = outcome;
      if (await quarantine(dir, entry.name, `replay threw: ${err instanceof Error ? err.message : String(err)}`)) result.bad += 1;
      continue;
    }
    if (outcome.kind === 'timed-out') {
      const quarantined = quarantine(dir, entry.name, `replay did not finish within ${timeoutMs} ms`);
      const session = spooled.session;
      const marker = Date.now();
      abandonedReplays.set(session, marker);
      outcome.late(quarantined, () => {
        if (abandonedReplays.get(session) === marker) abandonedReplays.delete(session);
      });
      if (await quarantined) result.bad += 1;
      result.timedOut += 1;
      deferredSessions.add(spooled.session);
      continue;
    }
    await agentSide().files.rm(file, { force: true });
    result.applied += 1;
    if (refusedByOlder) {
      result.refusedReplayed += 1;
      refusedReplayedSessions.add(spooled.session);
    }
  }
  if (result.refused > 0) {
    log.warn({ refused: result.refused, kinds: refusedKinds, sessions: [...refusedSessions].slice(0, 20) },
      `hook spool: ${result.refused} event(s) the hook route refused on their token (401/403), not replayed`);
  }
  if (result.refusedReplayed > 0) {
    log.info({ refusedReplayed: result.refusedReplayed, sessions: [...refusedReplayedSessions].slice(0, 20), bootAt },
      `hook spool: ${result.refusedReplayed} event(s) an older server refused on a token this server accepts, replayed`);
  }
  if (result.metadataOnly > 0) {
    log.info({ metadataOnly: result.metadataOnly, droppedBodyLength }, `hook spool: ${result.metadataOnly} event(s) spooled without their body (too large), not replayed`);
  }
  if (result.applied > 0) {
    log.info({ applied: result.applied, from: kept[0].at, to: kept[kept.length - 1].at, spooledBecause: reasons }, `replayed ${result.applied} spooled hook event(s)`);
  }
  return result;
};
