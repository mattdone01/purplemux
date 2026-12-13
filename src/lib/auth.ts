import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import type { JWTPayload } from 'jose';
import { authSessionSecret } from '@/lib/auth-secret-holder';
import {
  SESSION_LIFETIME_S,
  getAuthSessionStore,
  type TKeyChangeCause,
  type ISessionClient,
  type ISessionGrant,
  type IAuthSession,
} from '@/lib/auth-session-store';
import { SESSION_SUBJECT } from '@/lib/session-subject';

export const SESSION_COOKIE = 'session-token';
export const MAX_AGE = SESSION_LIFETIME_S;

const UNKNOWN_CLIENT: ISessionClient = { remoteAddr: null, userAgent: null, device: 'unknown' };

const getSecret = () => new TextEncoder().encode(authSessionSecret() ?? undefined);

const signGrant = async ({ jti, iatS, expS }: ISessionGrant, operator?: string): Promise<string> => {
  const trimmedOperator = typeof operator === 'string' && operator.trim() ? operator.trim() : undefined;
  return new SignJWT({
    sub: SESSION_SUBJECT,
    ...(trimmedOperator ? { operator: trimmedOperator } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(jti)
    .setIssuedAt(iatS)
    .setExpirationTime(expS)
    .sign(getSecret());
};

export const sessionActorFromPayload = (
  payload: { sub?: unknown; operator?: unknown } | null | undefined,
): string | null => {
  if (!payload || typeof payload.sub !== 'string' || !payload.sub) return null;
  const op = typeof payload.operator === 'string' && payload.operator.trim() ? payload.operator.trim() : null;
  return op ? `operator:${op}` : payload.sub;
};

/** Records a new session for this client and returns its token. */
export const signSessionToken = async (client: ISessionClient = UNKNOWN_CLIENT, operator?: string): Promise<string> =>
  signGrant(getAuthSessionStore().create(client), operator);

/**
 * The session key changed: record its fingerprint (never the key) and end every session signed with the old key, with
 * its open sockets.
 */
export const sessionKeyChanged = (cause: TKeyChangeCause, key: string): void => {
  const store = getAuthSessionStore();
  store.recordKeyChange(cause, key);
  store.revokeAll('rotation');
};

export type TSessionRefusal = 'bad-signature' | 'expired' | 'no-jti' | 'unknown-jti' | 'revoked';

export type TSessionVerdict =
  | { ok: true; payload: JWTPayload & { jti: string; sid: string }; session: IAuthSession }
  | { ok: false; refusal: TSessionRefusal };

/**
 * A session token passes only with a good signature, an `exp` in the future, and a jti that `auth.sqlite` holds with
 * no revocation. A token signed before session records existed has no jti and fails.
 */
export const checkSessionToken = async (token: string, client: ISessionClient | null = null): Promise<TSessionVerdict> => {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] }));
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) return { ok: false, refusal: 'expired' };
    getAuthSessionStore().record('bad-signature', { client });
    return { ok: false, refusal: 'bad-signature' };
  }
  const store = getAuthSessionStore();
  const jti = typeof payload.jti === 'string' && payload.jti ? payload.jti : null;
  if (!jti) {
    store.record('unknown-jti', { client, detail: 'no jti' });
    return { ok: false, refusal: 'no-jti' };
  }
  const check = store.check(jti);
  if (!check.ok) {
    if (check.reason === 'expired') return { ok: false, refusal: 'expired' };
    store.record(check.reason === 'unknown' ? 'unknown-jti' : 'revoked-session', { jti, client });
    return { ok: false, refusal: check.reason === 'unknown' ? 'unknown-jti' : 'revoked' };
  }
  store.touch(jti);
  return { ok: true, payload: { ...payload, jti, sid: check.session.sessionId }, session: check.session };
};

export const verifySessionToken = async (token: string, client: ISessionClient | null = null) => {
  const verdict = await checkSessionToken(token, client);
  return verdict.ok ? verdict.payload : null;
};

/** The token of the child session once a session is past half its life; null while it is younger, or when it ended. */
export const renewSessionToken = async (
  payload: JWTPayload & { jti: string },
  client: ISessionClient,
  now = Date.now(),
): Promise<string | null> => {
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  const remaining = exp - Math.floor(now / 1000);
  if (remaining <= 0 || remaining >= MAX_AGE / 2) return null;
  const grant = getAuthSessionStore().renew(payload.jti, client, now);
  const operator = typeof payload.operator === 'string' ? payload.operator : undefined;
  return grant ? signGrant(grant, operator) : null;
};

/** Ends the session (and its renewal chain) that this token belongs to. False when the token names no live session. */
export const revokeSessionToken = async (
  token: string,
  reason: 'logout' | 'owner',
  client: ISessionClient | null,
): Promise<boolean> => {
  const verdict = await checkSessionToken(token, client);
  if (!verdict.ok) return false;
  return getAuthSessionStore().revokeChain(verdict.payload.jti, reason, client) > 0;
};

export const buildCookieHeader = (token: string, secure: boolean) => {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Path=/`,
    `Max-Age=${MAX_AGE}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
};

export const clearCookieHeader = () =>
  `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;

export const isSecureRequest = (req: { headers: Record<string, string | string[] | undefined> }) => {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') return proto === 'https';
  return false;
};

export const extractCookie = (header: string, name: string): string | undefined => {
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq !== -1 && trimmed.slice(0, eq) === name) {
      return trimmed.slice(eq + 1);
    }
  }
  return undefined;
};

export const verifyRequestSession = async (
  cookieHeader: string | undefined,
  client: ISessionClient | null = null,
): Promise<boolean> => {
  const token = extractCookie(cookieHeader ?? '', SESSION_COOKIE);
  if (!token) return false;
  return !!(await verifySessionToken(token, client));
};
