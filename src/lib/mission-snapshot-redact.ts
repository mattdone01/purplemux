/**
 * A Mission Control snapshot read with a service token (token scoping, ruling Q1) carries no sign-in field and no
 * token. The sign-in record of an answer (its `jti`, device and address, with the session that made it) is the
 * owner's: a service token is a timer, and it reads the items and the answers without it.
 *
 * The check is by key name, at every depth, so a field the sign-in work adds later under one of these names is
 * removed without a change here. A key is removed when it names:
 * - the sign-in record or a part of it: `jti`, `auth`, `answerAuth`, `missionAnswerAuth`, `mission_answer_auth`,
 *   `device`, `deviceId`, `userAgent`, `address`, `remoteAddr` (the session audit's name), `remoteAddress`, `ip`,
 *   `ipAddress`, `sessionId`, `authSessionId`, `hmac`, `signature` (snake_case forms too);
 * - a credential: `token`, `tokens`, `secret`, `password`, `cookie`, `apiKey`, or a key that ends in `Token` or
 *   `_token`. A count such as `inputTokens` is not a credential and stays.
 */

const SIGN_IN_KEYS = new Set([
  'jti', 'auth', 'answerauth', 'missionanswerauth', 'device', 'deviceid', 'useragent', 'address', 'remoteaddr',
  'remoteaddress', 'ip', 'ipaddress', 'sessionid', 'authsessionid', 'hmac', 'signature',
]);
const CREDENTIAL_KEYS = new Set(['token', 'tokens', 'secret', 'password', 'cookie', 'apikey']);

/** `mission_answer_auth` and `missionAnswerAuth` compare the same. */
const folded = (key: string): string => key.replace(/_/g, '').toLowerCase();

export const isRedactedKey = (key: string): boolean => {
  const k = folded(key);
  return SIGN_IN_KEYS.has(k) || CREDENTIAL_KEYS.has(k) || /Token$/.test(key) || /_token$/i.test(key);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * A copy of `value` without any redacted key, at any depth of its arrays and plain objects. Every other value (a
 * string, a number, a Date) is kept as it is.
 */
export const redactForService = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map((entry) => redactForService(entry)) as T;
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isRedactedKey(key)) out[key] = redactForService(entry);
  }
  return out as T;
};
