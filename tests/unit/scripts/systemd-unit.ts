// Reads a systemd unit file that ships in the repo, for the tests that pin it (the runner unit, the restart budget).
// Each reader is strict: a shape it does not know throws, so a new shape changes a test before it can hide a key or a
// time.

export interface IEntry {
  section: string;
  key: string;
  value: string;
}

/** The unit's assignments in file order. A continued line or any other shape throws: it could hide a key. */
export const parseUnit = (text: string): IEntry[] => {
  const out: IEntry[] = [];
  let section = '';
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.endsWith(String.fromCharCode(92))) throw new Error(`line ${index + 1} is continued`);
    const header = /^\[([A-Za-z]+)\]$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    const at = line.indexOf('=');
    if (at < 1 || section === '') throw new Error(`line ${index + 1} is not a key in a section: ${line}`);
    out.push({ section, key: line.slice(0, at).trim(), value: line.slice(at + 1).trim() });
  }
  return out;
};

/** The units of systemd.time(7) that this reader knows, in milliseconds. */
const SPAN_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  msec: 1,
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
};

function refuseSpan(value: string): never {
  throw new Error(`not a time span this test reads: "${value}"`);
}

/**
 * A time span value (RestartSec and the like) in milliseconds, as systemd reads it: a bare number is seconds, and parts
 * such as `1min 30s` add up. Days and longer, `infinity` and any other shape throw.
 */
export const unitTimeSpanMs = (value: string): number => {
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1_000;
  if (text === '') refuseSpan(value);
  const part = /(\d+(?:\.\d+)?)\s*([a-z]+)\s*/y;
  let total = 0;
  while (part.lastIndex < text.length) {
    const match = part.exec(text);
    if (!match || !Object.hasOwn(SPAN_UNIT_MS, match[2])) refuseSpan(value);
    total += Number(match[1]) * SPAN_UNIT_MS[match[2]];
  }
  return total;
};
