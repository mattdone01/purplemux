import type { NextApiRequest, NextApiResponse } from 'next';
import { getConfig, verifyPassword } from '@/lib/config-store';
import { signSessionToken, buildCookieHeader, isSecureRequest } from '@/lib/auth';
import { authPasswordHash } from '@/lib/auth-secret-holder';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import {
  checkLoginSource,
  clearLoginFailures,
  isLoginRateLimited,
  localRefusalState,
  loginSourcePolicy,
  recordLoginFailure,
} from '@/lib/login-guard';
import { isBoundToLocalhostOnly } from '@/lib/access-filter';
import { sessionClientOfRequest } from '@/lib/session-client';
import { createLogger } from '@/lib/logger';

const log = createLogger('auth');
const OPERATOR_USERNAME_RE = /^[A-Za-z0-9._-]{1,48}$/;

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const store = getAuthSessionStore();
  const { forged, ...client } = sessionClientOfRequest(req);
  if (forged) store.record('client-header-dropped', { client, detail: '/api/auth/login' });

  const config = await getConfig();
  const policy = loginSourcePolicy(config.loginRefusedSources);
  if (policy.invalid.length > 0) log.warn(`loginRefusedSources: ${policy.invalid.length} entries are not an address or a range`);
  const refuseLocal = localRefusalState(config.loginRefuseLocal, isBoundToLocalhostOnly()).on;
  const source = checkLoginSource(policy, client.remoteAddr, { refuseLocal });
  if (!source.allowed) {
    store.record('login-refused', { client, detail: source.reason });
    return res.status(403).json({ error: 'Password sign-in is not accepted from this address.', code: source.reason });
  }

  if (isLoginRateLimited(client.remoteAddr)) {
    store.record('login-failed', { client, detail: 'rate-limited' });
    return res.status(429).json({ error: 'Too many login attempts. Please try again later.', code: 'rate-limited' });
  }

  const { password, username } = (req.body ?? {}) as { password?: unknown; username?: unknown };
  if (typeof password !== 'string' || !password) {
    recordLoginFailure(client.remoteAddr);
    store.record('login-failed', { client, detail: 'bad-password' });
    return res.status(401).json({ error: 'Invalid password.', code: 'bad-password' });
  }

  const requestedUser = typeof username === 'string' ? username.trim() : '';
  let authenticatedOperator: string | undefined;

  if (requestedUser && requestedUser.toLowerCase() !== 'owner') {
    if (!OPERATOR_USERNAME_RE.test(requestedUser)) {
      recordLoginFailure(client.remoteAddr);
      store.record('login-failed', { client, detail: 'bad-operator' });
      return res.status(401).json({ error: 'Invalid operator credentials.', code: 'bad-password' });
    }
    const matched = (config.operators ?? []).find(
      (op) => typeof op?.username === 'string' && op.username.toLowerCase() === requestedUser.toLowerCase(),
    );
    if (!matched?.passwordHash || !(await verifyPassword(password, matched.passwordHash))) {
      recordLoginFailure(client.remoteAddr);
      store.record('login-failed', { client, detail: 'bad-operator' });
      return res.status(401).json({ error: 'Invalid operator credentials.', code: 'bad-password' });
    }
    authenticatedOperator = matched.username;
  } else {
    const storedHash = authPasswordHash();
    if (!storedHash || !(await verifyPassword(password, storedHash))) {
      recordLoginFailure(client.remoteAddr);
      store.record('login-failed', { client, detail: 'bad-password' });
      return res.status(401).json({ error: 'Invalid password.', code: 'bad-password' });
    }
  }

  clearLoginFailures(client.remoteAddr);

  const token = await signSessionToken(client, authenticatedOperator);
  const secure = isSecureRequest(req);
  res.setHeader('Set-Cookie', buildCookieHeader(token, secure));
  return res.status(200).json({ ok: true, ...(authenticatedOperator ? { operator: authenticatedOperator } : {}) });
};

export default handler;
