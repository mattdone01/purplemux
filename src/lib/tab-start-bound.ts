import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { serverHome } from '@/lib/homes';
import { CLOCK_TICKS, hostBootId, hostBootMs } from '@/lib/lock';
import { createLogger } from '@/lib/logger';

// The start bound of a tab's marker scan (#223 r2, later_pane_start_record; ruling F). An unread process counts only
// when it started at or after this bound, so the host's old daemons (systemd --user, (sd-pam), ssh-agent) never make a
// close or a restart unconfirmed. The bound is a start time in clock ticks since boot, as /proc/<pid>/stat gives it. An
// earlier bound is always safe: it counts more unread processes, never fewer. The bound, in this order:
// 1. the record: the pane shell's start, written when the session is made (createSession) or, for a session made before
//    this code, by the backfill after the boot. A record of another boot is no record.
// 2. a session that lives and has no record: the earliest of its oldest pane start and its `session_created`.
// 3. a session that is gone and has no record: the tab's `createdAt`, else its `lastRestartAt`, as ticks, 10 min earlier.
//    A tab time from before this boot (the tab outlived a reboot): the time this boot's record store was first written,
//    the server's first start in this boot, after the user manager's daemons; if that is unknown, no bound (#223 r3 (1)).
// 4. none of them: no bound. A legacy tab with neither time fails safe: its close or restart stays unconfirmed while an
//    old unread daemon lives.
// With a record, a session that lives also gives its oldest pane start: the bound is the earlier of the two. A session
// keeps the earliest record of this boot: a revival never moves it later, and only a confirmed restart, whose reap
// proved every process of the tab gone, drops it for the new session's (#223 r3 (2)).

const log = createLogger('tab-start-bound');

/**
 * Taken off `session_created` (whole seconds, by the wall clock at the session's start) before it is turned into ticks:
 * the rounding, and a clock step between then and now.
 */
export const SESSION_CREATED_SLACK_MS = 60_000;

/**
 * Taken off a tab's `createdAt` or `lastRestartAt` before it is turned into ticks. `lastRestartAt` is written after the
 * new session started and its agent launched, so it can come well after the pane shell; the slack covers that launch
 * and a clock step.
 */
export const TAB_SINCE_SLACK_MS = 10 * 60_000;

/** The most sessions the record file keeps; past it the oldest records go. */
export const SESSION_STARTS_MAX = 4096;

const START_TIME = /^\d{1,20}$/;

/**
 * A wall time in ms since the epoch as a start time in clock ticks since this boot, `slackMs` earlier. Never under 0:
 * a time before the boot gives the boot itself.
 */
export const ticksOfWallMs = (ms: number, slackMs: number, bootMs: number = hostBootMs()): string =>
  String(Math.max(0, Math.floor(((ms - slackMs - bootMs) * CLOCK_TICKS) / 1000)));

/** The earliest of the start times given; null when none is given. */
export const earliestStart = (...starts: Array<string | null | undefined>): string | null => {
  let earliest: string | null = null;
  for (const start of starts) {
    if (start === null || start === undefined || !START_TIME.test(start)) continue;
    if (earliest === null || BigInt(start) < BigInt(earliest)) earliest = start;
  }
  return earliest;
};

// --- the record ----------------------------------------------------------------------------------------------------

interface ISessionStart {
  /** The start bound, in clock ticks since the boot the file names. */
  start: string;
  /** When the record was written, ms since the epoch: the oldest go first past SESSION_STARTS_MAX. */
  at: number;
}

interface ISessionStartsFile {
  /** The boot the records belong to (/proc/sys/kernel/random/boot_id): ticks of another boot mean nothing here. */
  bootId: string | null;
  /** When the store was first written in this boot, in ticks: the bound for a tab time from before this boot. */
  since: string | null;
  sessions: Record<string, ISessionStart>;
}

const startsFile = (): string => path.join(serverHome(), '.purplemux', 'session-starts.json');

const g = globalThis as unknown as { __ptSessionStarts?: ISessionStartsFile; __ptSessionStartsWrite?: Promise<unknown> };

const isStartRecord = (value: unknown): value is ISessionStart =>
  typeof value === 'object' && value !== null && typeof (value as ISessionStart).start === 'string'
  && START_TIME.test((value as ISessionStart).start) && Number.isFinite((value as ISessionStart).at);

/** The records of this boot: a file of another boot, or one that cannot be read, gives none. */
const loadStarts = (): ISessionStartsFile => {
  if (g.__ptSessionStarts) return g.__ptSessionStarts;
  const boot = hostBootId();
  const starts: ISessionStartsFile = { bootId: boot, since: null, sessions: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(startsFile(), 'utf-8')) as { bootId?: unknown; since?: unknown; sessions?: unknown };
    if (boot !== null && raw.bootId === boot && typeof raw.since === 'string' && START_TIME.test(raw.since)) starts.since = raw.since;
    if (boot !== null && raw.bootId === boot && typeof raw.sessions === 'object' && raw.sessions !== null) {
      for (const [session, value] of Object.entries(raw.sessions as Record<string, unknown>)) {
        if (isStartRecord(value)) starts.sessions[session] = { start: value.start, at: value.at };
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`session-starts.json could not be read, no records this run: ${err instanceof Error ? err.message : err}`);
    }
  }
  g.__ptSessionStarts = starts;
  return starts;
};

/**
 * Writes the records as they stand, one write at a time; false when the write failed (the records stay in memory). The
 * first write of a boot sets `since`.
 */
const persistStarts = (): Promise<boolean> => {
  const starts = loadStarts();
  starts.since ??= ticksOfWallMs(Date.now(), 0);
  const write = (g.__ptSessionStartsWrite ?? Promise.resolve()).then(async () => {
    const file = startsFile();
    const tmp = `${file}.tmp`;
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(loadStarts()), { mode: 0o600 });
      await fsp.rename(tmp, file);
      return true;
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      log.warn(`session-starts.json write failed: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  });
  g.__ptSessionStartsWrite = write;
  return write;
};

/** The record of `session` in this boot, or null. */
export const recordedSessionStart = (session: string): string | null => {
  const starts = loadStarts();
  if (starts.bootId === null) return null;
  return Object.hasOwn(starts.sessions, session) ? starts.sessions[session].start : null;
};

/**
 * Records the start bounds `starts` (session to ticks). A session keeps the earliest record of this boot; `onlyMissing`
 * keeps any record that exists (the backfill). Past SESSION_STARTS_MAX the oldest records go. No record is kept where
 * the boot is unknown.
 */
export const recordSessionStarts = async (starts: ReadonlyMap<string, string>, opts: { onlyMissing?: boolean } = {}): Promise<boolean> => {
  const file = loadStarts();
  if (file.bootId === null) return false;
  let changed = false;
  const now = Date.now();
  for (const [session, start] of starts) {
    if (!START_TIME.test(start)) continue;
    const kept = Object.hasOwn(file.sessions, session) ? file.sessions[session].start : null;
    if (kept !== null && (opts.onlyMissing || earliestStart(kept, start) === kept)) continue;
    file.sessions[session] = { start, at: now };
    changed = true;
  }
  if (!changed) return true;
  const names = Object.keys(file.sessions);
  if (names.length > SESSION_STARTS_MAX) {
    names.sort((a, b) => file.sessions[a].at - file.sessions[b].at);
    for (const old of names.slice(0, names.length - SESSION_STARTS_MAX)) delete file.sessions[old];
  }
  return persistStarts();
};

/** Drops the records of `sessions`: after a confirmed restart, the new session's record replaces the old one. */
export const forgetSessionStarts = async (sessions: readonly string[]): Promise<boolean> => {
  const file = loadStarts();
  const known = sessions.filter((session) => Object.hasOwn(file.sessions, session));
  if (known.length === 0) return true;
  for (const session of known) delete file.sessions[session];
  return persistStarts();
};

/** When the store was first written in this boot, in ticks; null when it was not, or the boot is unknown. */
export const sessionStartsSince = (): string | null => {
  const file = loadStarts();
  return file.bootId === null ? null : file.since;
};

/** Writes the store once in this boot, with no record, so `since` is the server's first start (the boot backfill). */
export const markSessionStartsBoot = async (): Promise<boolean> => {
  const file = loadStarts();
  if (file.bootId === null) return false;
  if (file.since !== null) return true;
  return persistStarts();
};

/** For the tests: the records in memory are read again from the file at the next use. */
export const forgetLoadedSessionStarts = (): void => {
  delete g.__ptSessionStarts;
  delete g.__ptSessionStartsWrite;
};

// --- the bound -----------------------------------------------------------------------------------------------------

/** What a session that lives tells of its start: its oldest pane start, and its `session_created` as ticks. */
export interface ISessionLiveStarts {
  oldestPane: string | null;
  created: string | null;
}

export interface ITabStartBoundInput {
  session: string;
  alive: boolean;
  /** The tab's `createdAt`, else its `lastRestartAt` (ms since the epoch); undefined when it has neither. */
  tabSinceMs?: number;
}

export interface ITabStartBoundDeps {
  recorded: (session: string) => string | null;
  liveStarts: (session: string) => Promise<ISessionLiveStarts>;
  ticksOf: (ms: number, slackMs: number) => string;
  /** When this boot started, ms since the epoch. */
  bootMs: () => number;
  /** When the record store was first written in this boot, in ticks; null when unknown. */
  since: () => string | null;
}

/** Which source gave the bound: for the reap's audit line. */
export type TTabStartBoundSource = 'record' | 'session' | 'tab' | 'boot' | 'none';

/** The start bound of the marker scan of a tab's close or restart, and its source (the rules at the top). */
export const tabStartBound = async (
  input: ITabStartBoundInput,
  deps: ITabStartBoundDeps,
): Promise<{ startedAfter: string | null; source: TTabStartBoundSource }> => {
  const recorded = deps.recorded(input.session);
  const live = input.alive ? await deps.liveStarts(input.session) : { oldestPane: null, created: null };
  if (recorded !== null) return { startedAfter: earliestStart(recorded, live.oldestPane), source: 'record' };
  const fromSession = earliestStart(live.oldestPane, live.created);
  if (fromSession !== null) return { startedAfter: fromSession, source: 'session' };
  if (input.tabSinceMs !== undefined && Number.isFinite(input.tabSinceMs)) {
    if (input.tabSinceMs - TAB_SINCE_SLACK_MS >= deps.bootMs()) {
      return { startedAfter: deps.ticksOf(input.tabSinceMs, TAB_SINCE_SLACK_MS), source: 'tab' };
    }
    // A tab time from before this boot would give 0, and the old daemons would count (#223 r3 (1)).
    const since = deps.since();
    return since === null ? { startedAfter: null, source: 'none' } : { startedAfter: since, source: 'boot' };
  }
  return { startedAfter: null, source: 'none' };
};

/** A tab's start time for the fallback: `createdAt`, else `lastRestartAt`; undefined when it has neither. */
export const tabSinceMs = (tab: { createdAt?: number; lastRestartAt?: number }): number | undefined =>
  tab.createdAt ?? tab.lastRestartAt;

/** The kill option of a tab's start time (`IKillSessionOptions.tabSinceMs`), or none when the tab has neither time. */
export const tabSinceOption = (tab: { createdAt?: number; lastRestartAt?: number }): { tabSinceMs?: number } => {
  const since = tabSinceMs(tab);
  return since === undefined ? {} : { tabSinceMs: since };
};
