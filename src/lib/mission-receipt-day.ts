import { aedtDayStart } from '@/lib/fleet-cost/estimate';

const DAY_MS = 86_400_000;

/** The AEDT day `YYYY-MM-DD` as [start, end) in epoch ms; today when absent. Null when the text is not a date. */
export const aedtDayRange = (day: string | null, now: number): { day: string; start: number; end: number } | null => {
  const noonOf = (text: string): number | null => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return null;
    const noon = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 1); // 12:00 AEDT, 11:00 AEST
    return new Date(noon).toISOString().slice(0, 10) === text ? noon : null;
  };
  const anchor = day === null ? now : noonOf(day);
  if (anchor === null) return null;
  const start = aedtDayStart(anchor);
  // The next day's start, read at the next day's noon: a day that changes zone is 23 or 25 hours long.
  const end = aedtDayStart(start + DAY_MS + DAY_MS / 2);
  const label = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(start));
  return { day: label, start, end };
};
