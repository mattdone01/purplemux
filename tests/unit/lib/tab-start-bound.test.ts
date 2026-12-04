import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLOCK_TICKS } from '@/lib/lock';
import {
  earliestStart,
  forgetLoadedSessionStarts,
  recordedSessionStart,
  recordSessionStarts,
  SESSION_CREATED_SLACK_MS,
  SESSION_STARTS_MAX,
  TAB_SINCE_SLACK_MS,
  tabSinceMs,
  tabSinceOption,
  tabStartBound,
  ticksOfWallMs,
  type ISessionLiveStarts,
  type ITabStartBoundDeps,
} from '@/lib/tab-start-bound';

// #223 r2 (later_pane_start_record): the start bound of a tab's marker scan. The record first, then a live session's
// panes and session_created, then the tab's own start time; else no bound.

const mockHome = vi.hoisted(() => ({ value: '' }));
const boot = vi.hoisted(() => ({ id: 'boot-a' as string | null }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/lock')>()),
  hostBootId: () => boot.id,
}));

const startsFile = () => path.join(mockHome.value, '.purplemux', 'session-starts.json');

describe('ticksOfWallMs: a wall time as ticks since the boot, earlier by the slack', () => {
  it('ms after the boot times CLOCK_TICKS per second, rounded down', () => {
    expect(CLOCK_TICKS).toBe(100);
    expect(ticksOfWallMs(1_000_000 + 5_000, 0, 1_000_000)).toBe('500');
    expect(ticksOfWallMs(1_000_000 + 5_009, 0, 1_000_000)).toBe('500');
    expect(ticksOfWallMs(1_000_000 + 65_000, SESSION_CREATED_SLACK_MS, 1_000_000)).toBe('500');
  });

  it('a time before the boot, or the slack past it, gives the boot itself (0)', () => {
    expect(ticksOfWallMs(999_000, 0, 1_000_000)).toBe('0');
    expect(ticksOfWallMs(1_000_000 + 5_000, TAB_SINCE_SLACK_MS, 1_000_000)).toBe('0');
  });
});

describe('earliestStart', () => {
  it('the smallest decimal start time, compared as numbers; null for none', () => {
    expect(earliestStart('9', '10')).toBe('9');
    expect(earliestStart('18446744073709551615', '18446744073709551614')).toBe('18446744073709551614');
    expect(earliestStart(null, undefined, '7')).toBe('7');
    expect(earliestStart(null, undefined)).toBeNull();
    expect(earliestStart()).toBeNull();
  });

  it('ignores a value that is not a start time', () => {
    expect(earliestStart('1e3', '-1', '', '12')).toBe('12');
  });
});

describe('tabStartBound: the record, then the session, then the tab', () => {
  const deps = (recorded: string | null, live: ISessionLiveStarts = { oldestPane: null, created: null }) => {
    const asked: string[] = [];
    const ticks: Array<[number, number]> = [];
    const value: ITabStartBoundDeps = {
      recorded: () => recorded,
      liveStarts: async (session) => {
        asked.push(session);
        return live;
      },
      ticksOf: (ms, slack) => {
        ticks.push([ms, slack]);
        return String(ms);
      },
    };
    return { value, asked, ticks };
  };

  it('a record of a live session: the earlier of the record and its oldest pane; session_created is not used', async () => {
    const d = deps('500', { oldestPane: '400', created: '1' });
    expect(await tabStartBound({ session: 's', alive: true, tabSinceMs: 9 }, d.value)).toEqual({ startedAfter: '400', source: 'record' });
    const later = deps('500', { oldestPane: '600', created: '1' });
    expect(await tabStartBound({ session: 's', alive: true }, later.value)).toEqual({ startedAfter: '500', source: 'record' });
  });

  it('a record of a gone session: the record; the panes are not read', async () => {
    const d = deps('500');
    expect(await tabStartBound({ session: 's', alive: false, tabSinceMs: 9 }, d.value)).toEqual({ startedAfter: '500', source: 'record' });
    expect(d.asked).toEqual([]);
  });

  it('a live session with no record: the earlier of its oldest pane start and session_created', async () => {
    expect(await tabStartBound({ session: 's', alive: true }, deps(null, { oldestPane: '400', created: '350' }).value))
      .toEqual({ startedAfter: '350', source: 'session' });
    expect(await tabStartBound({ session: 's', alive: true }, deps(null, { oldestPane: '400', created: null }).value))
      .toEqual({ startedAfter: '400', source: 'session' });
  });

  it('a gone session with no record: the tab\'s start time as ticks, earlier by TAB_SINCE_SLACK_MS', async () => {
    const d = deps(null);
    expect(await tabStartBound({ session: 's', alive: false, tabSinceMs: 123_456 }, d.value)).toEqual({ startedAfter: '123456', source: 'tab' });
    expect(d.ticks).toEqual([[123_456, TAB_SINCE_SLACK_MS]]);
  });

  it('a live session whose panes give nothing and no record: the tab\'s start time', async () => {
    expect(await tabStartBound({ session: 's', alive: true, tabSinceMs: 77 }, deps(null).value)).toEqual({ startedAfter: '77', source: 'tab' });
  });

  it('nothing known: no bound (a legacy tab fails safe)', async () => {
    expect(await tabStartBound({ session: 's', alive: false }, deps(null).value)).toEqual({ startedAfter: null, source: 'none' });
    expect(await tabStartBound({ session: 's', alive: false, tabSinceMs: Number.NaN }, deps(null).value)).toEqual({ startedAfter: null, source: 'none' });
  });

  it('tabSinceMs: createdAt, else lastRestartAt; the kill option is empty with neither', () => {
    expect(tabSinceMs({ createdAt: 1, lastRestartAt: 2 })).toBe(1);
    expect(tabSinceMs({ lastRestartAt: 2 })).toBe(2);
    expect(tabSinceMs({})).toBeUndefined();
    expect(tabSinceOption({ createdAt: 1 })).toEqual({ tabSinceMs: 1 });
    expect(tabSinceOption({})).toEqual({});
  });
});

describe('the record file (session-starts.json)', () => {
  beforeEach(async () => {
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-session-starts-'));
    boot.id = 'boot-a';
    forgetLoadedSessionStarts();
  });

  afterEach(async () => {
    forgetLoadedSessionStarts();
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  it('records a start, reads it back, and keeps it on disk with this boot', async () => {
    expect(recordedSessionStart('s1')).toBeNull();
    expect(await recordSessionStarts(new Map([['s1', '500']]))).toBe(true);
    expect(recordedSessionStart('s1')).toBe('500');
    const onDisk = JSON.parse(await fs.readFile(startsFile(), 'utf-8')) as { bootId: string; sessions: Record<string, { start: string }> };
    expect(onDisk.bootId).toBe('boot-a');
    expect(onDisk.sessions.s1.start).toBe('500');
    expect((await fs.stat(startsFile())).mode & 0o777).toBe(0o600);
    forgetLoadedSessionStarts();
    expect(recordedSessionStart('s1')).toBe('500');
  });

  it('a file of another boot gives no record, and the next write replaces it', async () => {
    await recordSessionStarts(new Map([['s1', '500']]));
    forgetLoadedSessionStarts();
    boot.id = 'boot-b';
    expect(recordedSessionStart('s1')).toBeNull();
    await recordSessionStarts(new Map([['s2', '9']]));
    const onDisk = JSON.parse(await fs.readFile(startsFile(), 'utf-8')) as { bootId: string; sessions: Record<string, unknown> };
    expect(onDisk).toMatchObject({ bootId: 'boot-b' });
    expect(Object.keys(onDisk.sessions)).toEqual(['s2']);
  });

  it('with no boot id (no /proc) nothing is recorded or read', async () => {
    boot.id = null;
    expect(await recordSessionStarts(new Map([['s1', '500']]))).toBe(false);
    expect(recordedSessionStart('s1')).toBeNull();
  });

  it('onlyMissing keeps a record that exists (the backfill); a plain write replaces it', async () => {
    await recordSessionStarts(new Map([['s1', '500']]));
    await recordSessionStarts(new Map([['s1', '1'], ['s2', '2']]), { onlyMissing: true });
    expect([recordedSessionStart('s1'), recordedSessionStart('s2')]).toEqual(['500', '2']);
    await recordSessionStarts(new Map([['s1', '600']]));
    expect(recordedSessionStart('s1')).toBe('600');
  });

  it('a start that is not a decimal start time is never recorded', async () => {
    await recordSessionStarts(new Map([['s1', '1e3'], ['s2', '-1']]));
    expect([recordedSessionStart('s1'), recordedSessionStart('s2')]).toEqual([null, null]);
  });

  it('a file that does not parse, or a record of the wrong shape, gives no record and no error', async () => {
    await fs.mkdir(path.dirname(startsFile()), { recursive: true });
    await fs.writeFile(startsFile(), '{not json');
    expect(recordedSessionStart('s1')).toBeNull();
    forgetLoadedSessionStarts();
    await fs.writeFile(startsFile(), JSON.stringify({
      bootId: 'boot-a',
      sessions: { s1: { start: 5, at: 1 }, s2: { start: '7', at: 1 }, s3: null, s4: { start: '1e3', at: 1 }, s5: { start: '7', at: 'x' } },
    }));
    expect(['s1', 's2', 's3', 's4', 's5'].map(recordedSessionStart)).toEqual([null, '7', null, null, null]);
  });

  it(`past ${SESSION_STARTS_MAX} records the oldest go first`, async () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      await recordSessionStarts(new Map([['oldest', '1']]));
      now.mockReturnValue(2_000);
      await recordSessionStarts(new Map(Array.from({ length: SESSION_STARTS_MAX }, (_, i) => [`s${i}`, '2'] as [string, string])));
    } finally {
      now.mockRestore();
    }
    expect(recordedSessionStart('oldest')).toBeNull();
    expect(recordedSessionStart('s0')).toBe('2');
    expect(recordedSessionStart(`s${SESSION_STARTS_MAX - 1}`)).toBe('2');
  });
});
