import { BlockList, isIP } from 'net';
import { networkInterfaces } from 'os';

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


/** `::ffff:10.0.0.1` and `10.0.0.1` are one client; an IPv6 zone id is dropped. */
export const normalizeAddress = (address: string | null | undefined): string | null => {
  if (!address) return null;
  const bare = address.split('%')[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare);
  return mapped ? mapped[1] : bare.toLowerCase();
};

/** The eight 16-bit groups of an IPv6 address, or null. An embedded IPv4 tail counts as two groups. */
const ipv6Groups = (address: string): number[] | null => {
  if (isIP(address) !== 6) return null;
  let text = address;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail[1].split('.').map(Number);
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const part = (value: string | undefined) => (value ? value.split(':').map((group) => parseInt(group, 16)) : []);
  const left = part(head);
  const right = part(rest);
  const fill = rest === undefined ? [] : new Array(8 - left.length - right.length).fill(0);
  const groups = [...left, ...fill, ...right];
  return groups.length === 8 ? groups : null;
};

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/**
 * The limiter key of an address. Every loopback address (127/8, ::1) is one key, so a local client cannot get fresh
 * attempts by changing its source address; an IPv6 client is keyed by its /64, the smallest block a host is given.
 */
export const limiterKey = (address: string | null | undefined): string => {
  const normalized = normalizeAddress(address);
  if (!normalized) return 'unknown';
  const family = isIP(normalized);
  if (!family) return 'unknown';
  if (LOOPBACK.check(normalized, family === 6 ? 'ipv6' : 'ipv4')) return 'loopback';
  if (family === 4) return normalized;
  const groups = ipv6Groups(normalized);
  return groups ? `${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64` : 'unknown';
};

const keyOf = limiterKey;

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

/** Builds the refusal list of other hosts from `loginRefusedSources`: addresses and CIDR ranges, IPv4 or IPv6. */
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

/** Interfaces whose subnet is a host-internal bridge: containers and virtual machines on this host sit behind them. */
const BRIDGE_INTERFACE = /^(?:docker|br-|veth|lxdbr|virbr)/;

type TInterfaces = ReturnType<typeof networkInterfaces>;

/**
 * The sources on this host itself: loopback, every address of every interface, and the whole subnet of each bridge
 * interface. Read from the interfaces at each call, so an address or a bridge added after start is covered.
 */
export const localLoginSources = (interfaces: TInterfaces = networkInterfaces()): BlockList => {
  const blocked = new BlockList();
  blocked.addSubnet('127.0.0.0', 8, 'ipv4');
  blocked.addAddress('::1', 'ipv6');
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const type = entry.family === 'IPv6' ? 'ipv6' : 'ipv4';
      const address = normalizeAddress(entry.address);
      if (!address || !isIP(address)) continue;
      blocked.addAddress(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
      if (!BRIDGE_INTERFACE.test(name) || !entry.cidr) continue;
      const [network, prefixText] = entry.cidr.split('/');
      const prefix = Number(prefixText);
      if (isIP(network) && Number.isInteger(prefix)) blocked.addSubnet(network, prefix, type);
    }
  }
  return blocked;
};

export type TLoginSourceVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'local-source' | 'refused-source' | 'address-unknown' };

export interface ILoginSourceOptions {
  /** Refuse this host's own sources. On by default; off only when the server listens on loopback alone. */
  refuseLocal?: boolean;
  interfaces?: TInterfaces;
}

/**
 * Whether a password sign-in may come from `address`.
 *
 * 1. A sign-in whose address the server cannot attest (no valid client header) reached the internal port from this
 *    host, so it is refused whenever any refusal applies.
 * 2. A source on this host (loopback, an own interface address, a bridge subnet) is refused unless `refuseLocal` is
 *    false.
 * 3. A source in `loginRefusedSources` (other hosts) is refused.
 */
export const checkLoginSource = (
  policy: ILoginSourcePolicy,
  address: string | null,
  options: ILoginSourceOptions = {},
): TLoginSourceVerdict => {
  const refuseLocal = options.refuseLocal ?? true;
  if (!refuseLocal && !policy.configured) return { allowed: true };
  const normalized = normalizeAddress(address);
  const family = normalized ? isIP(normalized) : 0;
  if (!normalized || !family) return { allowed: false, reason: 'address-unknown' };
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (refuseLocal && localLoginSources(options.interfaces).check(normalized, type)) {
    return { allowed: false, reason: 'local-source' };
  }
  return policy.configured && policy.blocked.check(normalized, type)
    ? { allowed: false, reason: 'refused-source' }
    : { allowed: true };
};

export type TLocalRefusalState = { on: true } | { on: false; why: 'loopback-bind' | 'config' };

/**
 * Whether a password sign-in from this host is refused. Off while the server listens on loopback alone (no other place
 * to sign in from), or when the config sets `loginRefuseLocal: false`. On otherwise.
 */
export const localRefusalState = (loginRefuseLocal: unknown, boundToLoopbackOnly: boolean): TLocalRefusalState => {
  if (boundToLoopbackOnly) return { on: false, why: 'loopback-bind' };
  if (loginRefuseLocal === false) return { on: false, why: 'config' };
  return { on: true };
};

/** The start log line: the state only, never an address. */
export const describeLocalRefusal = (state: TLocalRefusalState): string =>
  state.on ? 'login local refusal: on' : `login local refusal: off (${state.why})`;
