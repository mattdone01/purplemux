import type { NextApiRequest, NextApiResponse } from 'next';
import { SESSION_COOKIE, clearCookieHeader, extractCookie, revokeSessionToken } from '@/lib/auth';
import { sessionClientOfRequest } from '@/lib/session-client';

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  const token = extractCookie(req.headers.cookie ?? '', SESSION_COOKIE);
  // Only a POST ends the session: a cross-site GET can still reach this route with the cookie.
  if (token && req.method === 'POST') await revokeSessionToken(token, 'logout', sessionClientOfRequest(req));
  res.setHeader('Set-Cookie', clearCookieHeader());
  return res.status(200).json({ ok: true });
};

export default handler;
