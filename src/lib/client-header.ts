import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';

/**
 * The outer server tells the in-process Next server the client's address in this header. Its value carries an HMAC
 * made with a key that lives only in this process and changes at each start, so a caller that reaches the internal
 * port directly cannot name an address of its choice.
 */
export const CLIENT_HEADER = 'x-pmux-client';

const g = globalThis as unknown as { __ptClientHeaderKey?: Buffer };

const key = (): Buffer => {
  if (!g.__ptClientHeaderKey) g.__ptClientHeaderKey = randomBytes(32);
  return g.__ptClientHeaderKey;
};

const mac = (address: string): string => createHmac('sha256', key()).update(address).digest('base64url');

export const signClientHeader = (address: string): string => `${address}|${mac(address)}`;

export type TClientHeader = { state: 'absent' } | { state: 'valid'; address: string } | { state: 'invalid' };

export const readClientHeader = (value: string | string[] | null | undefined): TClientHeader => {
  if (value === null || value === undefined) return { state: 'absent' };
  if (typeof value !== 'string') return { state: 'invalid' };
  const split = value.lastIndexOf('|');
  if (split <= 0) return { state: 'invalid' };
  const address = value.slice(0, split);
  const given = Buffer.from(value.slice(split + 1));
  const expected = Buffer.from(mac(address));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { state: 'invalid' };
  return { state: 'valid', address };
};

/** Replaces whatever the client sent in the header with the signed address of the socket. */
export const stampClientHeader = (headers: IncomingHttpHeaders, address: string | undefined): void => {
  delete headers[CLIENT_HEADER];
  if (address) headers[CLIENT_HEADER] = signClientHeader(address);
};
