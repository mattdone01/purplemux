import { CLIENT_HEADER, readClientHeader } from '@/lib/client-header';
import type { ISessionClient } from '@/lib/auth-session-store';

const BROWSERS: Array<[RegExp, string]> = [
  [/\bEdg(?:A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|CriOS|Chromium)\//, 'Chrome'],
  [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];

const SYSTEMS: Array<[RegExp, string]> = [
  [/\b(?:iPhone|iPad|iPod)\b/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bLinux\b/, 'Linux'],
];

const first = (ua: string, table: Array<[RegExp, string]>): string | null => {
  for (const [pattern, name] of table) if (pattern.test(ua)) return name;
  return null;
};

/** A short label for the device list, from the user agent: "phone app", "web: Chrome on macOS". */
export const deviceLabel = (userAgent: string | null | undefined): string => {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'unknown';
  // The phone app's HTTP client (dart:io) sends its default agent.
  if (/^Dart\//.test(ua)) return 'phone app';
  if (/\bElectron\//.test(ua)) {
    const system = first(ua, SYSTEMS);
    return system ? `desktop app on ${system}` : 'desktop app';
  }
  const browser = first(ua, BROWSERS);
  if (browser) {
    const system = first(ua, SYSTEMS);
    return system ? `web: ${browser} on ${system}` : `web: ${browser}`;
  }
  const tool = /^([A-Za-z][\w.-]{0,31})\//.exec(ua);
  return tool ? `other: ${tool[1]}` : 'other';
};

type THeaderValue = string | string[] | null | undefined;

/**
 * The client of a request as the Next side sees it. The address comes only from a valid signed client header;
 * `forged` is set when a header was present and did not verify.
 */
export const sessionClientFrom = (get: (name: string) => THeaderValue): ISessionClient & { forged: boolean } => {
  const rawAgent = get('user-agent');
  const userAgent = typeof rawAgent === 'string' && rawAgent ? rawAgent : null;
  const header = readClientHeader(get(CLIENT_HEADER));
  return {
    remoteAddr: header.state === 'valid' ? header.address : null,
    userAgent,
    device: deviceLabel(userAgent),
    forged: header.state === 'invalid',
  };
};

export const sessionClientOfRequest = (req: { headers: Record<string, THeaderValue> }) =>
  sessionClientFrom((name) => req.headers[name]);

/** The client of a socket the outer server holds itself (a WebSocket upgrade). */
export const sessionClientOfSocket = (address: string | undefined, userAgent: string | undefined): ISessionClient => ({
  remoteAddr: address ?? null,
  userAgent: userAgent || null,
  device: deviceLabel(userAgent),
});
