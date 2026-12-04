import { describe, expect, it, vi } from 'vitest';
import { readSystemResources, sessionCountOf } from '@/hooks/use-system-resources';

// The S5d r1 gate: the hook's poll keeps an unknown session count unknown (null, a dash on the bar), and keeps a known
// empty count as 0.

const metrics = async () => ({ cpu: 12.5, memory: { used: 4096 } });

describe('the status bar poll (readSystemResources)', () => {
  it.each([
    ['an unknown list', { count: null }, null],
    ['a known empty list', { count: 0 }, 0],
    ['a known list', { count: 4 }, 4],
    ['a served error', { error: 'tmux reset failed' }, null],
    ['no body', null, null],
    ['a count that is not a number', { count: '2' }, null],
  ])('%s gives %s', async (_name, body, expected) => {
    const fetchJson = vi.fn(async () => body);
    expect(await readSystemResources(metrics, fetchJson)).toEqual({ cpu: 12.5, memory: { used: 4096 }, tmuxSessions: expected });
    expect(fetchJson).toHaveBeenCalledWith('/api/system/tmux-sessions');
  });

  it('reads the count of a body as the poll does', () => {
    expect(sessionCountOf({ count: 0 })).toBe(0);
    expect(sessionCountOf({ count: null })).toBeNull();
  });
});
