import { BlockList, isIP } from 'net';

export const LOGIN_MAX_FAILURES = 16;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_ADDRESSES = 10_000;

interface IFailureWindow {
  count: number;
  firstAt: number;
}

const g = globalThis as unknown as { __ptLoginFailures?: Map<string, IFailureWindow> };
if (!g.__ptLoginFailures) g.__ptLoginFailures = new Map();
const failures = g.__ptLoginFailures;

const keyOf = (address: string | null): string => normalizeAddress(address) ?? 'unknown';

/** `::ffff:10.0.0.1` and `10.0.0.1` are one client; an IPv6 zone id is dropped. */
export const normalizeAddress = (address: string | null | undefined): string | null => {
  if (!address) return null;
  const bare = address.split('%')[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare);
  return mapped ? mapped[1] : bare.toLowerCase();
};

/** Failed sign-ins are counted per client address, so one address cannot lock every other client out. */
export const isLoginRateLimited = (address: string | null, now = Date.now()): boolean => {
  const key = keyOf(address);
  const entry = failures.get(key);
  if (!entry) return false;
  if (now - entry.firstAt > LOGIN_WINDOW_MS) {
    failures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
};

export const recordLoginFailure = (address: string | null, now = Date.now()): void => {
  const key = keyOf(address);
  const entry = failures.get(key);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    failures.set(key, { count: 1, firstAt: now });
  } else {
    entry.count++;
  }
  if (failures.size > MAX_TRACKED_ADDRESSES) {
    for (const [k, value] of failures) if (now - value.firstAt > LOGIN_WINDOW_MS) failures.delete(k);
  }
};

export const clearLoginFailures = (address: string | null): void => {
  failures.delete(keyOf(address));
};

/** Tests only. */
export const resetLoginFailuresForTests = (): void => {
  failures.clear();
};

export interface ILoginSourcePolicy {
  blocked: BlockList;
  /** Entries of the config value that are not an address or a CIDR range; they refuse nothing. */
  invalid: string[];
  configured: boolean;
}

/** Builds the refusal list from `loginRefusedSources`: addresses and CIDR ranges, IPv4 or IPv6. */
export const loginSourcePolicy = (entries: unknown): ILoginSourcePolicy => {
  const blocked = new BlockList();
  const invalid: string[] = [];
  const list = Array.isArray(entries) ? entries : [];
  let configured = false;
  for (const raw of list) {
    if (typeof raw !== 'string') {
      invalid.push(String(raw));
      continue;
    }
    const entry = raw.trim();
    const [address, prefixText, ...rest] = entry.split('/');
    const family = isIP(address);
    const prefix = prefixText === undefined ? (family === 6 ? 128 : 32) : Number(prefixText);
    const maxPrefix = family === 6 ? 128 : 32;
    if (!family || rest.length > 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix
      || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) {
      invalid.push(entry);
      continue;
    }
    blocked.addSubnet(address, prefix, family === 6 ? 'ipv6' : 'ipv4');
    configured = true;
  }
  return { blocked, invalid, configured };
};

export type TLoginSourceVerdict = { allowed: true } | { allowed: false; reason: 'refused-source' | 'address-unknown' };

/**
 * A sign-in from a listed address is refused. With a list in place, a sign-in whose address the server cannot
 * attest (no valid client header) is refused too: it reached the internal port from this host.
 */
export const checkLoginSource = (policy: ILoginSourcePolicy, address: string | null): TLoginSourceVerdict => {
  if (!policy.configured) return { allowed: true };
  const normalized = normalizeAddress(address);
  if (!normalized) return { allowed: false, reason: 'address-unknown' };
  const family = isIP(normalized);
  if (!family) return { allowed: false, reason: 'address-unknown' };
  return policy.blocked.check(normalized, family === 6 ? 'ipv6' : 'ipv4')
    ? { allowed: false, reason: 'refused-source' }
    : { allowed: true };
};
