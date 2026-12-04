import type { NextApiRequest } from 'next';
import { SESSION_COOKIE, checkSessionToken, extractCookie } from '@/lib/auth';
import type { IAuthEvent, IAuthSession, ISessionClient } from '@/lib/auth-session-store';
import { MissionControlError } from '@/lib/mission-control-errors';
import { deviceLabel, sessionClientOfRequest } from '@/lib/session-client';

export interface ISignedInDevice {
  /** The session id: never the jti, which stays in auth.sqlite. */
  id: string;
  device: string;
  remoteAddr: string | null;
  userAgent: string | null;
  signedInAt: number;
  lastSeenAt: number | null;
  expiresAt: number;
  current: boolean;
}

export interface IHumanSession {
  session: IAuthSession;
  client: ISessionClient;
}

/** A browser or phone session from the cookie; a CLI or tab token never passes here. */
export const requireHumanSession = async (req: NextApiRequest): Promise<IHumanSession> => {
  const client = sessionClientOfRequest(req);
  const token = extractCookie(req.headers.cookie ?? '', SESSION_COOKIE);
  const verdict = token ? await checkSessionToken(token, client) : null;
  if (!verdict?.ok) throw new MissionControlError(401, 'unauthorized', 'Authentication required');
  return { session: verdict.session, client };
};

export const signedInDevice = (session: IAuthSession, current: IAuthSession): ISignedInDevice => ({
  id: session.sessionId,
  device: session.device,
  remoteAddr: session.remoteAddr,
  userAgent: session.userAgent,
  signedInAt: session.loginAt,
  lastSeenAt: session.lastSeenAt,
  expiresAt: session.expiresAt,
  current: session.rootJti === current.rootJti,
});

/** One row of the sign-in log as the device page shows it: no jti. */
export interface IAuthEventView {
  id: number;
  at: number;
  lastAt: number;
  count: number;
  kind: string;
  sessionId: string | null;
  remoteAddr: string | null;
  device: string;
  detail: string | null;
}

export const RECENT_AUTH_EVENTS = 50;
export const KEY_CHANGES_SHOWN = 10;

export const authEventView = (event: IAuthEvent): IAuthEventView => ({
  id: event.id,
  at: event.at,
  lastAt: event.lastAt,
  count: event.count,
  kind: event.kind,
  sessionId: event.sessionId,
  remoteAddr: event.remoteAddr,
  device: deviceLabel(event.userAgent),
  detail: event.detail,
});
