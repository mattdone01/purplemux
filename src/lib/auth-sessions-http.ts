import type { NextApiRequest } from 'next';
import { SESSION_COOKIE, checkSessionToken, extractCookie } from '@/lib/auth';
import type { IAuthSession, ISessionClient } from '@/lib/auth-session-store';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sessionClientOfRequest } from '@/lib/session-client';

export interface ISignedInDevice {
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
  id: session.jti,
  device: session.device,
  remoteAddr: session.remoteAddr,
  userAgent: session.userAgent,
  signedInAt: session.loginAt,
  lastSeenAt: session.lastSeenAt,
  expiresAt: session.expiresAt,
  current: session.rootJti === current.rootJti,
});
