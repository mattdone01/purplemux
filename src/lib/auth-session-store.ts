import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { limiterKey } from '@/lib/login-guard';
import {
  closeAllSessionSockets,
  closeSessionSockets,
  recheckSessionSockets,
  startSessionSocketRecheck,
  stopSessionSocketRecheck,
} from '@/lib/auth-socket-registry';
import { serverHome } from '@/lib/homes';

const log = createLogger('auth');

export const SESSION_LIFETIME_S = 7 * 86400;
/** A renewed parent stays valid this long, so requests already in flight with it do not fail. */
export const RENEWAL_GRACE_MS = 60_000;
const TOUCH_INTERVAL_MS = 60_000;
const EVENT_THROTTLE_MS = 60_000;
const SESSION_RETENTION_MS = 90 * 86400_000;
const EVENT_RETENTION_MS = 365 * 86400_000;
const MAX_TEXT = 512;

export type TRevokeReason = 'logout' | 'expired' | 'owner' | 'rotation' | 'renewed';

/**
 * Why the session key changed: a new password, the first setup, a rotation, or a key at start that differs from the
 * last one recorded (a change made outside the server, or the first start with this file).
 */
export type TKeyChangeCause = 'password-change' | 'setup' | 'rotation' | 'start';

/** A fingerprint of the session key: the first 12 hex characters of a SHA-256 over a fixed prefix and the key. */
export const keyFingerprint = (key: string): string =>
  createHash('sha256').update(`purplemux-key-fp:${key}`).digest('hex').slice(0, 12);

export interface IKeyChange {
  at: number;
  cause: string;
  fingerprint: string;
}

export type TAuthEventKind =
  | 'login-ok'
  | 'login-failed'
  | 'login-refused'
  | 'logout'
  | 'renew'
  | 'revoke'
  | 'bad-signature'
  | 'unknown-jti'
  | 'revoked-session'
  | 'token-rejected'
  | 'client-header-dropped'
  | 'key-changed'
  | 'workspace-token-rotated';

/**
 * Refusals a client can repeat at will: one row per kind, address and reason each minute; `count` keeps the number of
 * repeats.
 */
const THROTTLED_KINDS = new Set<TAuthEventKind>([
  'bad-signature', 'unknown-jti', 'revoked-session', 'token-rejected', 'client-header-dropped', 'login-refused',
  'login-failed',
]);

export interface ISessionClient {
  remoteAddr: string | null;
  userAgent: string | null;
  device: string;
}

/** What a session token carries: the jti and its JWT times, in seconds. */
export interface ISessionGrant {
  jti: string;
  iatS: number;
  expS: number;
}

export interface IAuthSession {
  jti: string;
  /** A random id of the session row that is not a credential: the one id that leaves auth.sqlite. */
  sessionId: string;
  rootJti: string;
  parentJti: string | null;
  childJti: string | null;
  createdAt: number;
  loginAt: number;
  expiresAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  revokeReason: TRevokeReason | null;
  userAgent: string | null;
  remoteAddr: string | null;
  device: string;
}

export interface IAuthEvent {
  id: number;
  at: number;
  lastAt: number;
  count: number;
  kind: TAuthEventKind;
  jti: string | null;
  sessionId: string | null;
  remoteAddr: string | null;
  userAgent: string | null;
  detail: string | null;
}

export type TSessionCheck = { ok: true; session: IAuthSession } | { ok: false; reason: 'unknown' | 'revoked' | 'expired' };

interface ISessionRow {
  jti: string;
  session_id: string;
  root_jti: string;
  parent_jti: string | null;
  child_jti: string | null;
  created_at: number;
  login_at: number;
  iat_s: number;
  exp_s: number;
  expires_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoke_reason: TRevokeReason | null;
  user_agent: string | null;
  remote_addr: string | null;
  device: string;
}

interface IEventRow {
  id: number;
  at: number;
  last_at: number;
  count: number;
  kind: TAuthEventKind;
  jti: string | null;
  session_id: string | null;
  remote_addr: string | null;
  user_agent: string | null;
  detail: string | null;
}

/** Read when the store opens, not at import: HOME may be set after this module loads. */
const defaultDbPath = (): string => path.join(serverHome(), '.purplemux', 'auth.sqlite');

const clip = (value: string | null | undefined): string | null =>
  value ? value.slice(0, MAX_TEXT) : null;

const sessionFromRow = (row: ISessionRow): IAuthSession => ({
  jti: row.jti,
  sessionId: row.session_id,
  rootJti: row.root_jti,
  parentJti: row.parent_jti,
  childJti: row.child_jti,
  createdAt: row.created_at,
  loginAt: row.login_at,
  expiresAt: row.expires_at,
  lastSeenAt: row.last_seen_at,
  revokedAt: row.revoked_at,
  revokeReason: row.revoke_reason,
  userAgent: row.user_agent,
  remoteAddr: row.remote_addr,
  device: row.device,
});

const grantFromRow = (row: ISessionRow): ISessionGrant => ({ jti: row.jti, iatS: row.iat_s, expS: row.exp_s });

const isActive = (row: ISessionRow, now: number): boolean =>
  row.expires_at > now && (row.revoked_at === null || row.revoked_at > now);

/**
 * One throttle row per kind and client (the login limiter's key: all loopback is one client, IPv6 is its /64). A sign-in
 * keeps its reason apart; other details are client-chosen (a path), so they never split a row.
 */
const throttleKey = (kind: TAuthEventKind, remoteAddr: string | null, detail: string | null | undefined): string =>
  kind === 'login-refused' || kind === 'login-failed'
    ? `${kind}|${limiterKey(remoteAddr)}|${detail ?? ''}`
    : `${kind}|${limiterKey(remoteAddr)}`;

/** The first 8 characters of an id: enough to match journal lines to rows. */
export const shortId = (id: string | null | undefined): string => (id ? id.slice(0, 8) : '-');

/**
 * The record of every web and phone sign-in (`auth.sqlite`). A session token is valid only while its jti has an
 * active row here; a logout, an owner revoke or a rotation ends it at once. Only the server opens this file.
 */
export class AuthSessionStore {
  private readonly database: Database.Database;
  private readonly cache = new Map<string, ISessionRow>();
  private readonly touched = new Map<string, number>();
  private readonly throttled = new Map<string, { at: number; id: number }>();

  constructor(databasePath = defaultDbPath()) {
    if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new Database(databasePath);
    if (databasePath !== ':memory:') fs.chmodSync(databasePath, 0o600);
    this.database.pragma('journal_mode = WAL');
    this.database.pragma('busy_timeout = 5000');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (
        jti TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, root_jti TEXT NOT NULL, parent_jti TEXT, child_jti TEXT,
        created_at INTEGER NOT NULL, login_at INTEGER NOT NULL, iat_s INTEGER NOT NULL, exp_s INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, revoke_reason TEXT,
        user_agent TEXT, remote_addr TEXT, device TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_root_idx ON auth_sessions(root_jti);
      CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS auth_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, last_at INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, jti TEXT, session_id TEXT,
        remote_addr TEXT, user_agent TEXT, detail TEXT, fingerprint TEXT
      );
      CREATE INDEX IF NOT EXISTS auth_events_at_idx ON auth_events(at DESC);
    `);
  }

  close = (): void => {
    this.database.close();
  };

  private row = (jti: string): ISessionRow | undefined => {
    const cached = this.cache.get(jti);
    if (cached) return cached;
    const row = this.database.prepare('SELECT * FROM auth_sessions WHERE jti = ?').get(jti) as ISessionRow | undefined;
    if (row) this.cache.set(jti, row);
    return row;
  };

  private reload = (jti: string): ISessionRow | undefined => {
    this.cache.delete(jti);
    return this.row(jti);
  };

  private insert = (row: ISessionRow): void => {
    this.database.prepare(`INSERT INTO auth_sessions
      (jti,session_id,root_jti,parent_jti,child_jti,created_at,login_at,iat_s,exp_s,expires_at,last_seen_at,revoked_at,revoke_reason,
       user_agent,remote_addr,device)
      VALUES (@jti,@session_id,@root_jti,@parent_jti,@child_jti,@created_at,@login_at,@iat_s,@exp_s,@expires_at,@last_seen_at,
       @revoked_at,@revoke_reason,@user_agent,@remote_addr,@device)`).run(row);
    this.cache.set(row.jti, row);
  };

  private freshRow = (client: ISessionClient, now: number, parent?: ISessionRow): ISessionRow => {
    const jti = randomBytes(16).toString('hex');
    const iatS = Math.floor(now / 1000);
    const expS = iatS + SESSION_LIFETIME_S;
    return {
      jti,
      session_id: randomBytes(16).toString('hex'),
      root_jti: parent?.root_jti ?? jti,
      parent_jti: parent?.jti ?? null,
      child_jti: null,
      created_at: now,
      login_at: parent?.login_at ?? now,
      iat_s: iatS,
      exp_s: expS,
      expires_at: expS * 1000,
      last_seen_at: now,
      revoked_at: null,
      revoke_reason: null,
      user_agent: clip(client.userAgent),
      remote_addr: clip(client.remoteAddr),
      device: clip(client.device) ?? 'unknown',
    };
  };

  /** A new session at sign-in. */
  create = (client: ISessionClient, now = Date.now()): ISessionGrant => {
    const row = this.freshRow(client, now);
    this.insert(row);
    this.record('login-ok', { jti: row.jti, client }, now);
    return grantFromRow(row);
  };

  check = (jti: string, now = Date.now()): TSessionCheck => {
    const row = this.row(jti);
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.revoked_at !== null && row.revoked_at <= now) return { ok: false, reason: 'revoked' };
    if (row.expires_at <= now) return { ok: false, reason: 'expired' };
    return { ok: true, session: sessionFromRow(row) };
  };

  /** Notes that the session was used; writes at most once a minute per session. */
  touch = (jti: string, now = Date.now()): void => {
    const last = this.touched.get(jti) ?? 0;
    if (now - last < TOUCH_INTERVAL_MS) return;
    this.touched.set(jti, now);
    try {
      this.database.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE jti = ?').run(now, jti);
    } catch (err) {
      log.warn(`auth touch failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const cached = this.cache.get(jti);
    if (cached) cached.last_seen_at = now;
  };

  /**
   * The child of a session past half its life. The parent ends RENEWAL_GRACE_MS later. A second call for the same
   * parent returns the same child, so parallel requests that each renew get one session, not several.
   */
  renew = (parentJti: string, client: ISessionClient, now = Date.now()): ISessionGrant | null =>
    this.database.transaction((): ISessionGrant | null => {
      const parent = this.reload(parentJti);
      if (!parent || !isActive(parent, now)) return null;
      if (parent.child_jti) {
        const child = this.row(parent.child_jti);
        return child && isActive(child, now) ? grantFromRow(child) : null;
      }
      const child = this.freshRow({
        remoteAddr: client.remoteAddr ?? parent.remote_addr,
        userAgent: client.userAgent ?? parent.user_agent,
        device: client.device !== 'unknown' ? client.device : parent.device,
      }, now, parent);
      this.insert(child);
      const endsAt = Math.min(parent.revoked_at ?? Number.MAX_SAFE_INTEGER, now + RENEWAL_GRACE_MS);
      this.database.prepare(`UPDATE auth_sessions SET child_jti = ?, revoked_at = ?, revoke_reason = 'renewed'
        WHERE jti = ?`).run(child.jti, endsAt, parent.jti);
      this.reload(parent.jti);
      this.record('renew', { jti: child.jti, client, detail: `parent=${shortId(parent.session_id)}` }, now);
      return grantFromRow(child);
    })();

  /** Ends the whole renewal chain of `jti` at once. Returns how many sessions it ended. */
  revokeChain = (jti: string, reason: TRevokeReason, client: ISessionClient | null, now = Date.now()): number =>
    this.database.transaction((): number => {
      const row = this.reload(jti);
      if (!row) return 0;
      const result = this.database.prepare(`UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
        WHERE root_jti = ? AND expires_at > ? AND (revoked_at IS NULL OR revoked_at > ?)`)
        .run(now, reason, row.root_jti, now, now);
      for (const [cachedJti, cached] of this.cache) {
        if (cached.root_jti === row.root_jti) this.cache.delete(cachedJti);
      }
      if (result.changes > 0) {
        this.record(reason === 'logout' ? 'logout' : 'revoke', { jti, client, detail: `reason=${reason}` }, now);
      }
      closeSessionSockets(row.root_jti);
      return result.changes;
    })();

  /** Ends every session (a new session key, or the owner's "sign out everywhere"). */
  revokeAll = (reason: TRevokeReason, now = Date.now()): number => {
    const result = this.database.prepare(`UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
      WHERE expires_at > ? AND (revoked_at IS NULL OR revoked_at > ?)`).run(now, reason, now, now);
    this.cache.clear();
    if (result.changes > 0) this.record('revoke', { detail: `reason=${reason} sessions=${result.changes}` }, now);
    closeAllSessionSockets();
    return result.changes;
  };

  /** Whether any session of the sign-in that started at `rootJti` is still live. */
  chainActive = (rootJti: string, now = Date.now()): boolean =>
    this.database.prepare(`SELECT 1 FROM auth_sessions WHERE root_jti = ? AND expires_at > ?
      AND (revoked_at IS NULL OR revoked_at > ?) LIMIT 1`).get(rootJti, now, now) !== undefined;

  /** The session row with this non-secret id. */
  sessionById = (sessionId: string): IAuthSession | null => {
    const row = this.database.prepare('SELECT * FROM auth_sessions WHERE session_id = ?').get(sessionId) as ISessionRow | undefined;
    return row ? sessionFromRow(row) : null;
  };

  /** Sessions in use now, one per sign-in: a parent inside its renewal grace is hidden behind its child. */
  listActive = (now = Date.now()): IAuthSession[] =>
    (this.database.prepare(`SELECT * FROM auth_sessions
      WHERE child_jti IS NULL AND expires_at > ? AND (revoked_at IS NULL OR revoked_at > ?)
      ORDER BY COALESCE(last_seen_at, created_at) DESC, jti`).all(now, now) as ISessionRow[]).map(sessionFromRow);

  session = (jti: string): IAuthSession | null => {
    const row = this.reload(jti);
    return row ? sessionFromRow(row) : null;
  };

  recentEvents = (limit = 100): IAuthEvent[] =>
    (this.database.prepare('SELECT * FROM auth_events ORDER BY last_at DESC, id DESC LIMIT ?').all(limit) as IEventRow[])
      .map((row) => ({
        id: row.id,
        at: row.at,
        lastAt: row.last_at,
        count: row.count,
        kind: row.kind,
        jti: row.jti,
        sessionId: row.session_id,
        remoteAddr: row.remote_addr,
        userAgent: row.user_agent,
        detail: row.detail,
      }));

  /**
   * One audit row (best effort; a repeated refusal from one address within a minute adds to the last row's count), and
   * one journal line with the kind and the first 8 characters of the session id only: the jti, the address and the user
   * agent stay in this file.
   */
  record = (
    kind: TAuthEventKind,
    event: { jti?: string | null; client?: ISessionClient | null; detail?: string | null },
    now = Date.now(),
  ): boolean => {
    const remoteAddr = clip(event.client?.remoteAddr);
    const userAgent = clip(event.client?.userAgent);
    const jti = event.jti ?? null;
    let sessionId: string | null = null;
    try {
      sessionId = jti ? this.row(jti)?.session_id ?? null : null;
      if (THROTTLED_KINDS.has(kind)) {
        const key = throttleKey(kind, remoteAddr, event.detail);
        const last = this.throttled.get(key);
        if (last !== undefined && now - last.at < EVENT_THROTTLE_MS) {
          this.database.prepare('UPDATE auth_events SET count = count + 1, last_at = ? WHERE id = ?').run(now, last.id);
          return false;
        }
      }
      const result = this.database.prepare(`INSERT INTO auth_events
        (at,last_at,count,kind,jti,session_id,remote_addr,user_agent,detail) VALUES (?,?,1,?,?,?,?,?,?)`)
        .run(now, now, kind, jti, sessionId, remoteAddr, userAgent, clip(event.detail));
      if (THROTTLED_KINDS.has(kind)) {
        this.throttled.set(throttleKey(kind, remoteAddr, event.detail), { at: now, id: Number(result.lastInsertRowid) });
        if (this.throttled.size > 1000) {
          for (const [k, entry] of this.throttled) if (now - entry.at >= EVENT_THROTTLE_MS) this.throttled.delete(k);
        }
      }
    } catch (err) {
      // An audit write that fails must not turn a refusal into a server error; the journal line still goes out.
      log.error(`auth event write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const line = `auth ${kind} sid=${shortId(sessionId)}`;
    if (kind === 'login-ok' || kind === 'logout' || kind === 'renew' || kind === 'revoke' || kind === 'workspace-token-rotated') {
      log.info(line);
    } else log.warn(line);
    return true;
  };

  /** Marks ended sessions `expired` and drops rows past their retention. */
  /** Marks ended sessions expired, drops old rows, and closes the open sockets of every sign-in that ended. */
  sweep = (now = Date.now()): { expired: number; sessionsDeleted: number; eventsDeleted: number } => {
    const result = this.database.transaction(() => {
      const expired = this.database.prepare(`UPDATE auth_sessions SET revoked_at = expires_at, revoke_reason = 'expired'
        WHERE expires_at <= ? AND revoked_at IS NULL`).run(now).changes;
      const sessionsDeleted = this.database.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?')
        .run(now - SESSION_RETENTION_MS).changes;
      const eventsDeleted = this.database.prepare('DELETE FROM auth_events WHERE at <= ?')
        .run(now - EVENT_RETENTION_MS).changes;
      this.cache.clear();
      return { expired, sessionsDeleted, eventsDeleted };
    })();
    this.recheckSockets(now);
    return result;
  };

  /**
   * Records a change of the session key: one event with the cause and the key's fingerprint, and one log line with the
   * cause only. Never the key. Returns the fingerprint.
   */
  recordKeyChange = (cause: TKeyChangeCause, key: string, now = Date.now()): string => {
    const fingerprint = keyFingerprint(key);
    try {
      this.database.prepare(`INSERT INTO auth_events (at,last_at,count,kind,detail,fingerprint)
        VALUES (?,?,1,'key-changed',?,?)`).run(now, now, `cause=${cause}`, fingerprint);
    } catch (err) {
      log.error(`auth event write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    log.info(`session key changed cause=${cause}`);
    return fingerprint;
  };

  /** The last key changes, newest first. */
  keyChanges = (limit = 10): IKeyChange[] =>
    (this.database.prepare(`SELECT at, detail, fingerprint FROM auth_events WHERE kind = 'key-changed'
      ORDER BY at DESC, id DESC LIMIT ?`).all(limit) as Array<{ at: number; detail: string | null; fingerprint: string | null }>)
      .map((row) => ({ at: row.at, cause: (row.detail ?? '').replace(/^cause=/, ''), fingerprint: row.fingerprint ?? '' }));

  /** At start: records the key when it differs from the last one recorded (or none is), so an outside change shows. */
  noteKeyAtStart = (key: string, now = Date.now()): boolean => {
    const [last] = this.keyChanges(1);
    if (last && last.fingerprint === keyFingerprint(key)) return false;
    this.recordKeyChange('start', key, now);
    return true;
  };

  /** Closes the open sockets of every sign-in whose chain has ended (expiry, or a revoke another path missed). */
  recheckSockets = (now = Date.now()): number => recheckSessionSockets((root) => this.chainActive(root, now));
}

const g = globalThis as unknown as { __ptAuthSessionStore?: AuthSessionStore; __ptAuthSweepTimer?: NodeJS.Timeout };

export const getAuthSessionStore = (): AuthSessionStore => {
  if (!g.__ptAuthSessionStore) g.__ptAuthSessionStore = new AuthSessionStore();
  return g.__ptAuthSessionStore;
};

const SWEEP_INTERVAL_MS = 6 * 3600_000;

export const startAuthSessions = (): void => {
  const store = getAuthSessionStore();
  store.sweep();
  if (!g.__ptAuthSweepTimer) {
    g.__ptAuthSweepTimer = setInterval(() => {
      try {
        store.sweep();
      } catch (err) {
        log.warn(`auth sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, SWEEP_INTERVAL_MS);
    g.__ptAuthSweepTimer.unref();
  }
  startSessionSocketRecheck((root) => getAuthSessionStore().chainActive(root));
};

export const stopAuthSessions = (): void => {
  if (g.__ptAuthSweepTimer) clearInterval(g.__ptAuthSweepTimer);
  delete g.__ptAuthSweepTimer;
  stopSessionSocketRecheck();
};

/** Tests only: drop the singleton; with a path, open the next one there instead of under HOME. */
export const resetAuthSessionStoreForTests = (databasePath?: string): void => {
  stopAuthSessions();
  g.__ptAuthSessionStore?.close();
  delete g.__ptAuthSessionStore;
  if (databasePath) g.__ptAuthSessionStore = new AuthSessionStore(databasePath);
};
