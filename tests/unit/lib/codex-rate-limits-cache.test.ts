import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testing, cacheCodexRateLimitsFromJsonl } from '@/lib/codex-rate-limits-cache';

const written = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@/lib/rate-limits-cache', () => ({
  writeProviderRateLimitsIfNewer: async (provider: string, data: unknown) => {
    written.calls.push([provider, data]);
    return true;
  },
}));

describe('codex rate limits cache parsing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('extracts the latest token_count rate limits in Claude-compatible shape', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-02T03:00:00.000Z'));

    const lines = [
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-05-02T03:00:00.000Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 5, window_minutes: 300, resets_at: 1_777_000_000 },
            secondary: { used_percent: 3, window_minutes: 10_080, resets_at: 1_778_000_000 },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-05-02T03:05:00.000Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1_800_000_000 },
            secondary: { used_percent: 7, window_minutes: 10_080, resets_at: 1_900_000_000 },
          },
        },
      }),
    ];

    expect(__testing.extractLatestCodexRateLimits(lines)).toEqual({
      ts: Date.parse('2026-05-02T03:05:00.000Z') / 1000,
      five_hour: { used_percentage: 12, resets_at: 1_800_000_000 },
      seven_day: { used_percentage: 7, resets_at: 1_900_000_000 },
    });
  });

  it('falls back to primary and secondary when window_minutes is missing', () => {
    expect(__testing.normalizeRateLimits({
      primary: { used_percent: 22, resets_at: 1_800_000_000 },
      secondary: { used_percent: 9, resets_at: 1_900_000_000 },
    })).toMatchObject({
      five_hour: { used_percentage: 22, resets_at: 1_800_000_000 },
      seven_day: { used_percentage: 9, resets_at: 1_900_000_000 },
    });
  });

  it('does not duplicate an explicitly weekly primary window into five_hour', () => {
    expect(__testing.normalizeRateLimits({
      primary: { used_percent: 5, window_minutes: 10_080, resets_at: 1_900_000_000 },
    })).toMatchObject({
      five_hour: null,
      seven_day: { used_percentage: 5, resets_at: 1_900_000_000 },
    });
  });

  it('ignores explicit unrecognized durations instead of assigning them by position', () => {
    expect(__testing.normalizeRateLimits({
      primary: { used_percent: 5, window_minutes: 1_440, resets_at: 1_900_000_000 },
    })).toBeNull();
  });

  it('skips quota records without a valid source timestamp', () => {
    const rateLimits = {
      primary: { used_percent: 5, window_minutes: 10_080, resets_at: 1_900_000_000 },
    };
    expect(__testing.extractLatestCodexRateLimits([
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: rateLimits } }),
      JSON.stringify({ type: 'event_msg', timestamp: 'invalid', payload: { type: 'token_count', rate_limits: rateLimits } }),
    ])).toBeNull();
  });
});

// S5b2-2c: the last MiB comes through the agent side's tails. A refused read caches nothing.
describe('cacheCodexRateLimitsFromJsonl reads through the agent side', () => {
  const tokenCount = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-05-02T03:05:00.000Z',
    payload: { type: 'token_count', rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: 1_800_000_000 } } },
  });
  const filler = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'z'.repeat(1000) } });
  const rollout = (lines: string[]) => `${lines.join('\n')}\n`;
  const write = async (root: string, content: string): Promise<string> => {
    await fs.mkdir(root, { recursive: true });
    const file = path.join(await fs.mkdtemp(path.join(root, 'pmux-rl-')), 'rollout.jsonl');
    await fs.writeFile(file, content);
    return file;
  };
  afterEach(() => {
    written.calls.length = 0;
  });

  it('reads the whole last MiB in several tails: a record past the first 512 KiB is found', async () => {
    // About 700 KB before the record: the window is the whole file, and the record lies beyond its first tail.
    const file = await write(path.join(os.homedir(), '.codex', 'sessions'), rollout([...Array(700).fill(filler), tokenCount]));
    expect(await cacheCodexRateLimitsFromJsonl(file)).toBe(true);
    expect(written.calls).toHaveLength(1);
    expect(written.calls[0]).toMatchObject(['codex', { five_hour: { used_percentage: 12 } }]);
  });

  it('caches nothing for a rollout outside the sessions root', async () => {
    const file = await write(path.join(os.tmpdir(), 'pmux-rl-out'), rollout([tokenCount]));
    expect(await cacheCodexRateLimitsFromJsonl(file)).toBe(false);
    expect(written.calls).toEqual([]);
  });
});
