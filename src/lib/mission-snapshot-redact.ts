/**
 * A Mission Control snapshot read with a service token (token scoping) carries no sign-in field and no
 * token. The sign-in record of an answer (its `jti`, device and address, with the session that made it) is the
 * owner's: a service token is a timer, and it reads the items and the answers without it.
 *
 * The check is by key name, at every depth, so a field the sign-in work adds later under one of these names is
 * removed without a change here. A key is removed when it names:
 * - the sign-in record or a part of it: `jti`, `auth`, `answerAuth`, `missionAnswerAuth`, `mission_answer_auth`,
 *   `device`, `deviceId`, `userAgent`, `address`, `remoteAddr` (the session audit's name), `remoteAddress`, `ip`,
 *   `ipAddress`, `sessionId`, `authSessionId`, `hmac`, `signature` (snake_case forms too);
 * - a credential: `token`, `tokens`, `accessTokens`, `refreshTokens`, `secret`, `password`, `cookie`, `apiKey`, or
 *   a key that ends in `token` in any case (`tabToken`, `auth_token`, `csrftoken`). A count such as `inputTokens` or
 *   `tokenCount` is not a credential and stays.
 *
 * The value is first copied through JSON, as the route serves it: a class instance becomes the plain object of its
 * own fields, so the check sees every field that would leave the server.
 */

const SIGN_IN_KEYS = new Set([
  'jti', 'auth', 'answerauth', 'missionanswerauth', 'device', 'deviceid', 'useragent', 'address', 'remoteaddr',
  'remoteaddress', 'ip', 'ipaddress', 'sessionid', 'authsessionid', 'hmac', 'signature',
]);
const CREDENTIAL_KEYS = new Set(['token', 'tokens', 'accesstokens', 'refreshtokens', 'secret', 'password', 'cookie', 'apikey']);

/** `mission_answer_auth` and `missionAnswerAuth` compare the same. */
const folded = (key: string): string => key.replace(/_/g, '').toLowerCase();

export const isRedactedKey = (key: string): boolean => {
  const k = folded(key);
  return SIGN_IN_KEYS.has(k) || CREDENTIAL_KEYS.has(k) || /token$/i.test(key);
};

const strip = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(strip);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isRedactedKey(key)) out[key] = strip(entry);
  }
  return out;
};

/**
 * A copy of `value` as JSON would serve it, without any redacted key at any depth. A Date becomes its ISO string and
 * a class instance its own fields, as `res.json` would write them; `undefined` stays `undefined`.
 */
export const redactForService = <T>(value: T): T => {
  if (value === undefined) return value;
  return strip(JSON.parse(JSON.stringify(value))) as T;
};
