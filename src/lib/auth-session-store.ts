import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '@/lib/logger';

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
  | 'client-header-dropped';

/** Refusals a client can repeat at will: one row per kind, address and user agent each minute. */
const THROTTLED_KINDS = new Set<TAuthEventKind>([
  'bad-signature', 'unknown-jti', 'revoked-session', 'token-rejected', 'client-header-dropped',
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
  kind: TAuthEventKind;
  jti: string | null;
  remoteAddr: string | null;
  userAgent: string | null;
  detail: string | null;
}

export type TSessionCheck = { ok: true; session: IAuthSession } | { ok: false; reason: 'unknown' | 'revoked' | 'expired' };

interface ISessionRow {
  jti: string;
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
  kind: TAuthEventKind;
  jti: string | null;
  remote_addr: string | null;
  user_agent: string | null;
  detail: string | null;
}

const DEFAULT_DB_PATH = path.join(os.homedir(), '.purplemux', 'auth.sqlite');

const clip = (value: string | null | undefined): string | null =>
  value ? value.slice(0, MAX_TEXT) : null;

const sessionFromRow = (row: ISessionRow): IAuthSession => ({
  jti: row.jti,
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

/** The first 8 characters of a jti: enough to match journal lines to rows, too short to use. */
export const shortJti = (jti: string | null | undefined): string => (jti ? jti.slice(0, 8) : '-');

/**
 * The record of every web and phone sign-in (`auth.sqlite`). A session token is valid only while its jti has an
 * active row here; a logout, an owner revoke or a rotation ends it at once. Only the server opens this file.
 */
export class AuthSessionStore {
  private readonly database: Database.Database;
  private readonly cache = new Map<string, ISessionRow>();
  private readonly touched = new Map<string, number>();
  private readonly throttled = new Map<string, number>();

  constructor(databasePath = DEFAULT_DB_PATH) {
    if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new Database(databasePath);
    if (databasePath !== ':memory:') fs.chmodSync(databasePath, 0o600);
    this.database.pragma('journal_mode = WAL');
    this.database.pragma('busy_timeout = 5000');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (
        jti TEXT PRIMARY KEY, root_jti TEXT NOT NULL, parent_jti TEXT, child_jti TEXT,
        created_at INTEGER NOT NULL, login_at INTEGER NOT NULL, iat_s INTEGER NOT NULL, exp_s INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, revoke_reason TEXT,
        user_agent TEXT, remote_addr TEXT, device TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_root_idx ON auth_sessions(root_jti);
      CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx ON auth_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS auth_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, jti TEXT,
        remote_addr TEXT, user_agent TEXT, detail TEXT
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
      (jti,root_jti,parent_jti,child_jti,created_at,login_at,iat_s,exp_s,expires_at,last_seen_at,revoked_at,revoke_reason,
       user_agent,remote_addr,device)
      VALUES (@jti,@root_jti,@parent_jti,@child_jti,@created_at,@login_at,@iat_s,@exp_s,@expires_at,@last_seen_at,
       @revoked_at,@revoke_reason,@user_agent,@remote_addr,@device)`).run(row);
    this.cache.set(row.jti, row);
  };

  private freshRow = (client: ISessionClient, now: number, parent?: ISessionRow): ISessionRow => {
    const jti = randomBytes(16).toString('hex');
    const iatS = Math.floor(now / 1000);
    const expS = iatS + SESSION_LIFETIME_S;
    return {
      jti,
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
      this.record('renew', { jti: child.jti, client, detail: `parent=${shortJti(parent.jti)}` }, now);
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
      return result.changes;
    })();

  /** Ends every session (a new session key, or the owner's "sign out everywhere"). */
  revokeAll = (reason: TRevokeReason, now = Date.now()): number => {
    const result = this.database.prepare(`UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
      WHERE expires_at > ? AND (revoked_at IS NULL OR revoked_at > ?)`).run(now, reason, now, now);
    this.cache.clear();
    if (result.changes > 0) this.record('revoke', { detail: `reason=${reason} sessions=${result.changes}` }, now);
    return result.changes;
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
    (this.database.prepare('SELECT * FROM auth_events ORDER BY id DESC LIMIT ?').all(limit) as IEventRow[])
      .map((row) => ({
        id: row.id,
        at: row.at,
        kind: row.kind,
        jti: row.jti,
        remoteAddr: row.remote_addr,
        userAgent: row.user_agent,
        detail: row.detail,
      }));

  /**
   * One audit row (best effort), and one journal line with the kind and the jti's first 8 characters only: the address and the
   * user agent stay in this file.
   */
  record = (
    kind: TAuthEventKind,
    event: { jti?: string | null; client?: ISessionClient | null; detail?: string | null },
    now = Date.now(),
  ): boolean => {
    const remoteAddr = clip(event.client?.remoteAddr);
    const userAgent = clip(event.client?.userAgent);
    if (THROTTLED_KINDS.has(kind)) {
      const key = `${kind}|${remoteAddr ?? ''}|${userAgent ?? ''}`;
      const last = this.throttled.get(key);
      if (last !== undefined && now - last < EVENT_THROTTLE_MS) return false;
      this.throttled.set(key, now);
      if (this.throttled.size > 1000) {
        for (const [k, at] of this.throttled) if (now - at >= EVENT_THROTTLE_MS) this.throttled.delete(k);
      }
    }
    try {
      this.database.prepare(`INSERT INTO auth_events (at,kind,jti,remote_addr,user_agent,detail)
        VALUES (?,?,?,?,?,?)`).run(now, kind, event.jti ?? null, remoteAddr, userAgent, clip(event.detail));
    } catch (err) {
      // An audit write that fails must not turn a refusal into a server error; the journal line still goes out.
      log.error(`auth event write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const line = `auth ${kind} jti=${shortJti(event.jti)}`;
    if (kind === 'login-ok' || kind === 'logout' || kind === 'renew' || kind === 'revoke') log.info(line);
    else log.warn(line);
    return true;
  };

  /** Marks ended sessions `expired` and drops rows past their retention. */
  sweep = (now = Date.now()): { expired: number; sessionsDeleted: number; eventsDeleted: number } =>
    this.database.transaction(() => {
      const expired = this.database.prepare(`UPDATE auth_sessions SET revoked_at = expires_at, revoke_reason = 'expired'
        WHERE expires_at <= ? AND revoked_at IS NULL`).run(now).changes;
      const sessionsDeleted = this.database.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?')
        .run(now - SESSION_RETENTION_MS).changes;
      const eventsDeleted = this.database.prepare('DELETE FROM auth_events WHERE at <= ?')
        .run(now - EVENT_RETENTION_MS).changes;
      this.cache.clear();
      return { expired, sessionsDeleted, eventsDeleted };
    })();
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
};

export const stopAuthSessions = (): void => {
  if (g.__ptAuthSweepTimer) clearInterval(g.__ptAuthSweepTimer);
  delete g.__ptAuthSweepTimer;
};

/** Tests only: drop the singleton so the next call opens a file under the current HOME. */
export const resetAuthSessionStoreForTests = (): void => {
  stopAuthSessions();
  g.__ptAuthSessionStore?.close();
  delete g.__ptAuthSessionStore;
};
