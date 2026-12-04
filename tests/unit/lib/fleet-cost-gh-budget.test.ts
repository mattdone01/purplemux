import { describe, expect, it } from 'vitest';
import {
  BACK_OFF_MS, CALL_CAP, CALL_WINDOW_MS, CYCLE_MS, GhCallBudget, POOL_LIST_CALLS, POOL_READS_PER_CYCLE, POOL_RESERVE, RATE_FLOOR,
  ROTATED_SHARE, parseGhBudget, spentBudget, type IGhBudgetState,
} from '@/lib/fleet-cost/gh-budget';
import { FLEET_COST_INTERVAL_MS } from '@/lib/fleet-cost/fleet-cost-service';
import { RATE_LIMIT_MAX_HOLD_MS, type IGhRate } from '@/lib/gh-api';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const MIN = 60_000;

const rate = (remaining: number, resetAt = NOW + 30 * MIN, resource = 'core'): IGhRate =>
  ({ resource, limit: 5_000, remaining, used: 5_000 - remaining, resetAt, resetEpochS: Math.floor(resetAt / 1000) });

const state = (over: Partial<IGhBudgetState> = {}): IGhBudgetState => ({ calls: [], rotated: [], rate: null, holdUntil: null, ...over });

describe('GhCallBudget: the floor', () => {
  it('lets no call run below the floor, from the last answer, until that budget window resets', () => {
    const budget = new GhCallBudget();
    expect(budget.blocked(NOW, 'pool')).toBeNull();
    budget.observe(rate(RATE_FLOOR));
    expect(budget.blocked(NOW, 'pool')).toBeNull();
    budget.observe(rate(RATE_FLOOR - 1));
    expect(budget.blocked(NOW, 'pool')).toEqual({ reason: 'floor', until: NOW + 30 * MIN });
    expect(budget.blocked(NOW + 30 * MIN - 1, 'pool')).toEqual({ reason: 'floor', until: NOW + 30 * MIN });
    // At the reset GitHub fills the budget again: the old figure says nothing, so one call may learn the new one.
    expect(budget.blocked(NOW + 30 * MIN, 'pool')).toBeNull();
  });

  it('reads the floor from the core budget, and from an answer that names no resource', () => {
    const budget = new GhCallBudget();
    budget.observe(rate(10, NOW + 30 * MIN, 'graphql'));
    expect(budget.blocked(NOW, 'pool')).toBeNull();
    budget.observe(rate(10, NOW + 30 * MIN, 'unknown'));
    expect(budget.blocked(NOW, 'pool')?.reason).toBe('floor');
  });
});

describe('GhCallBudget: the own cap', () => {
  it('counts every call, refuses the call past the cap in any 60 minutes, and rolls the window', () => {
    const budget = new GhCallBudget();
    for (let i = 0; i < CALL_CAP; i += 1) {
      expect(budget.blocked(NOW + i * 1_000, 'pool')).toBeNull();
      budget.spend(NOW + i * 1_000, 'pool');
    }
    expect(budget.callsInWindow(NOW + CALL_CAP * 1_000)).toBe(CALL_CAP);
    // The 301st call waits until the first call leaves the window.
    expect(budget.blocked(NOW + CALL_CAP * 1_000, 'pool')).toEqual({ reason: 'cap', until: NOW + CALL_WINDOW_MS });
    expect(budget.blocked(NOW + CALL_WINDOW_MS - 1, 'pool')).toEqual({ reason: 'cap', until: NOW + CALL_WINDOW_MS });
    expect(budget.blocked(NOW + CALL_WINDOW_MS, 'pool')).toBeNull();
    expect(budget.callsInWindow(NOW + CALL_WINDOW_MS)).toBe(CALL_CAP - 1);
    budget.spend(NOW + CALL_WINDOW_MS, 'pool');
    expect(budget.blocked(NOW + CALL_WINDOW_MS, 'pool')).toEqual({ reason: 'cap', until: NOW + 1_000 + CALL_WINDOW_MS });
  });

  it('keeps at most the cap of calls, and the right one frees the next slot', () => {
    const many = Array.from({ length: CALL_CAP + 50 }, (_, i) => NOW - 50 * MIN + i);
    const budget = new GhCallBudget(state({ calls: many }));
    expect(budget.callsInWindow(NOW)).toBe(CALL_CAP);
    expect(budget.blocked(NOW, 'pool')).toEqual({ reason: 'cap', until: NOW - 50 * MIN + 50 + CALL_WINDOW_MS });
  });

  it('counts a call stamped after now (the clock moved back) as made now, so it leaves within the hour', () => {
    const budget = new GhCallBudget(state({ calls: Array.from({ length: CALL_CAP }, () => NOW + 24 * 60 * MIN) }));
    expect(budget.blocked(NOW, 'pool')).toEqual({ reason: 'cap', until: NOW + CALL_WINDOW_MS });
    expect(budget.blocked(NOW + CALL_WINDOW_MS, 'pool')).toBeNull();
  });
});

describe('GhCallBudget: the back-off', () => {
  it('holds every call for 60 minutes after a rate-limited answer, or until the retry time when that is later', () => {
    const early = new GhCallBudget();
    expect(early.backOff(NOW, NOW + 5 * MIN)).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
    expect(early.blocked(NOW + BACK_OFF_MS - 1, 'pool')).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
    expect(early.blocked(NOW + BACK_OFF_MS, 'pool')).toBeNull();

    const late = new GhCallBudget();
    expect(late.backOff(NOW, NOW + 65 * MIN)).toEqual({ reason: 'back-off', until: NOW + 65 * MIN });
    expect(late.blocked(NOW + BACK_OFF_MS, 'pool')).toEqual({ reason: 'back-off', until: NOW + 65 * MIN });

    const none = new GhCallBudget();
    expect(none.backOff(NOW, undefined)).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
  });

  it('never shortens a back-off that holds, and names the back-off before the floor and the cap', () => {
    const budget = new GhCallBudget(state({ calls: Array.from({ length: CALL_CAP }, () => NOW), rate: { remaining: 0, resetAt: NOW + 10 * MIN } }));
    budget.backOff(NOW, NOW + 65 * MIN);
    expect(budget.backOff(NOW + MIN, undefined)).toEqual({ reason: 'back-off', until: NOW + 65 * MIN });
    expect(budget.blocked(NOW + 2 * MIN, 'pool')?.reason).toBe('back-off');
    const floorAndCap = new GhCallBudget(state({ calls: Array.from({ length: CALL_CAP }, () => NOW), rate: { remaining: 0, resetAt: NOW + 10 * MIN } }));
    expect(floorAndCap.blocked(NOW, 'pool')?.reason).toBe('floor');
  });
});

describe('GhCallBudget: the pool share (FC1 review r1, ruling (a))', () => {
  it('sizes the pool share from the cycle: 30 cycles x (3 list calls + 3 reads) + 10 = 190 of 300, and the service runs that cycle', () => {
    expect(FLEET_COST_INTERVAL_MS).toBe(CYCLE_MS);
    expect(CALL_WINDOW_MS / CYCLE_MS).toBe(30);
    expect([POOL_LIST_CALLS, POOL_READS_PER_CYCLE, POOL_RESERVE, ROTATED_SHARE]).toEqual([3, 3, 190, 110]);
    expect(POOL_RESERVE + ROTATED_SHARE).toBe(CALL_CAP);
  });

  it('stops rotated calls at their share, until the oldest that counts leaves the window, and leaves the rest to the pool', () => {
    const budget = new GhCallBudget();
    for (let i = 0; i < ROTATED_SHARE; i += 1) budget.spend(NOW + i * 1_000, 'rotated');
    const at = NOW + ROTATED_SHARE * 1_000;
    expect(budget.blocked(at, 'rotated')).toEqual({ reason: 'share', until: NOW + CALL_WINDOW_MS });
    expect(budget.blocked(at, 'pool')).toBeNull();
    for (let i = 0; i < POOL_RESERVE; i += 1) {
      expect(budget.blocked(at, 'pool')).toBeNull();
      budget.spend(at, 'pool');
    }
    expect(budget.callsInWindow(at)).toBe(CALL_CAP);
    expect(budget.blocked(at, 'pool')).toEqual({ reason: 'cap', until: NOW + CALL_WINDOW_MS });
    // The cap comes before the share: a rotated call names the cap while every call of the hour is spent.
    expect(budget.blocked(at, 'rotated')?.reason).toBe('cap');
    expect(budget.blocked(NOW + CALL_WINDOW_MS, 'rotated')).toBeNull();
  });

  it('counts pool calls against the cap but never against the rotated share', () => {
    const budget = new GhCallBudget();
    for (let i = 0; i < CALL_CAP - 1; i += 1) budget.spend(NOW, 'pool');
    expect(budget.rotatedInWindow(NOW)).toBe(0);
    expect(budget.blocked(NOW, 'rotated')).toBeNull();
    budget.spend(NOW, 'rotated');
    expect(budget.blocked(NOW, 'rotated')?.reason).toBe('cap');
    const reloaded = new GhCallBudget(parseGhBudget(budget.serialize(), NOW));
    expect([reloaded.callsInWindow(NOW), reloaded.rotatedInWindow(NOW)]).toEqual([CALL_CAP, 1]);
  });

  it('knows a rate only before its reset', () => {
    const budget = new GhCallBudget();
    expect(budget.rateKnown(NOW)).toBe(false);
    budget.observe(rate(4_000, NOW + MIN));
    expect([budget.rateKnown(NOW), budget.rateKnown(NOW + MIN - 1), budget.rateKnown(NOW + MIN)]).toEqual([true, true, false]);
  });
});

describe('GhCallBudget: the saved state', () => {
  it('survives a reload', () => {
    const budget = new GhCallBudget();
    budget.spend(NOW - 2 * MIN, 'pool');
    budget.spend(NOW - MIN, 'pool');
    budget.observe(rate(4_000));
    budget.backOff(NOW, undefined);
    const again = new GhCallBudget(parseGhBudget(budget.serialize(), NOW));
    expect(again.callsInWindow(NOW)).toBe(2);
    expect(again.blocked(NOW, 'pool')).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
    expect(JSON.parse(again.serialize())).toEqual(JSON.parse(budget.serialize()));
  });

  it('bounds a saved value that no answer could give, and keeps a hold of up to that bound', () => {
    const far = NOW + 48 * 60 * MIN;
    const parsed = parseGhBudget(JSON.stringify({ calls: [NOW - 2 * CALL_WINDOW_MS, NOW - MIN], rotated: [NOW - 2 * CALL_WINDOW_MS, NOW - MIN], rate: { remaining: 10, resetAt: far }, holdUntil: far }), NOW);
    expect(parsed).toEqual({
      calls: [NOW - MIN], rotated: [NOW - MIN], rate: { remaining: 10, resetAt: NOW + RATE_LIMIT_MAX_HOLD_MS }, holdUntil: NOW + Math.max(BACK_OFF_MS, RATE_LIMIT_MAX_HOLD_MS), holdReason: 'back-off',
    });
    // A file saved before the hold reason existed reads as a back-off.
    expect(parseGhBudget(JSON.stringify({ calls: [], rotated: [], rate: null, holdUntil: null }), NOW)).toEqual(state({ holdReason: 'back-off' }));
  });

  it('FC1 fail-closed: a body with any field of the wrong shape is not a saved budget, so the caller counts the hour as spent', () => {
    const good = { calls: [NOW - MIN], rotated: [NOW - MIN], rate: { remaining: 4_000, resetAt: NOW + MIN }, holdUntil: null, holdReason: 'back-off' };
    expect(parseGhBudget(JSON.stringify(good), NOW)).not.toBeNull();
    const damaged: [string, unknown][] = [
      ['a call that is not a time', { ...good, calls: [NOW - MIN, 'x'] }],
      ['a null call', { ...good, calls: [null] }],
      ['a rotated call that is not a time', { ...good, rotated: ['x'] }],
      ['no rotated calls', { ...good, rotated: undefined }],
      ['rotated calls not a list', { ...good, rotated: 3 }],
      ['no calls', { ...good, calls: undefined }],
      ['calls not a list', { ...good, calls: { 0: NOW } }],
      ['a rate with no figure', { ...good, rate: { remaining: 'x', resetAt: NOW } }],
      ['a rate that is a list', { ...good, rate: [1, 2] }],
      ['a rate that is missing', { ...good, rate: undefined }],
      ['a hold that is not a time', { ...good, holdUntil: 'soon' }],
      ['a hold that is missing', { ...good, holdUntil: undefined }],
      ['a hold reason not known', { ...good, holdReason: 'floor' }],
    ];
    for (const [why, body] of damaged) expect([why, parseGhBudget(JSON.stringify(body), NOW)]).toEqual([why, null]);
    for (const body of ['nope', '', JSON.stringify([1, 2]), JSON.stringify(null), JSON.stringify({ rate: null })]) {
      expect(parseGhBudget(body, NOW)).toBeNull();
    }
  });

  it('FC1 fail-closed: a spent budget holds every call for the hour as no-count, survives a reload, and a later back-off names back-off', () => {
    const budget = new GhCallBudget(spentBudget(NOW));
    expect(budget.blocked(NOW, 'pool')).toEqual({ reason: 'no-count', until: NOW + CALL_WINDOW_MS });
    expect(budget.blocked(NOW + CALL_WINDOW_MS - 1, 'pool')?.reason).toBe('no-count');
    expect(budget.blocked(NOW + CALL_WINDOW_MS, 'pool')).toBeNull();
    const again = new GhCallBudget(parseGhBudget(budget.serialize(), NOW + MIN));
    expect(again.blocked(NOW + MIN, 'pool')).toEqual({ reason: 'no-count', until: NOW + CALL_WINDOW_MS });
    expect(again.backOff(NOW + 2 * MIN, undefined)).toEqual({ reason: 'back-off', until: NOW + 2 * MIN + BACK_OFF_MS });
    expect(again.blocked(NOW + 3 * MIN, 'pool')?.reason).toBe('back-off');
    expect(JSON.parse(again.serialize())).toMatchObject({ holdReason: 'back-off' });
  });
});
