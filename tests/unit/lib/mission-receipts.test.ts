import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  heldStepOutcome,
  heldStepWords,
  RECEIPT_PLACEHOLDER,
  RECEIPT_STATES,
  deletedWorkspacesFold,
  deletedWorkspacesLine,
  faceNow,
  isDeletedWorkspaceAnswer,
  isRedReceiptState,
  parseReceiptMode,
  pinFieldsRefusal,
  pinUntilRefusal,
  receiptLabel,
  receiptModeValueRefusal,
  receiptState,
  receiptStateAt,
  receiptTextRefusal,
  receiptTime,
  type IReceiptLabelContext,
} from '@/lib/mission-receipts';
import type { IMissionAnswerReceipt } from '@/types/mission-control';

interface IVector {
  name: string;
  now: number;
  receipt: IMissionAnswerReceipt;
  context: IReceiptLabelContext;
  state: string;
  label: string;
  tone: string;
}

const file = path.resolve('tests/fixtures/mission-receipt-states.json');
const { vectors } = JSON.parse(fs.readFileSync(file, 'utf8')) as { vectors: IVector[] };

describe('mission receipts: the shared vectors (design §1, §5)', () => {
  it.each(vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(receiptLabel(vector.receipt, vector.context, vector.now)).toEqual({ state: vector.state, label: vector.label, tone: vector.tone });
  });

  it('covers every state, the local turn to red and an unknown token', () => {
    // The phone copies this file byte for byte: a lost vector fails here, not on the phone alone.
    expect(vectors).toHaveLength(46);
    const states = new Set(vectors.map((vector) => vector.state));
    for (const state of RECEIPT_STATES) expect(states.has(state), state).toBe(true);
    expect(vectors.some((vector) => vector.receipt.state === 'waiting' && vector.state === 'late')).toBe(true);
    expect(vectors.some((vector) => !(RECEIPT_STATES as readonly string[]).includes(vector.state))).toBe(true);
  });

  it('the server rule and the face rule agree on every known served state', () => {
    // `orphaned` is served, never computed from the stamps (design §8.2): the face keeps it until done or closed.
    for (const vector of vectors.filter((v) => (RECEIPT_STATES as readonly string[]).includes(v.receipt.state) && v.receipt.state !== 'orphaned')) {
      expect(receiptState(vector.receipt, vector.now), vector.name).toBe(receiptStateAt(vector.receipt, vector.now));
    }
  });

  it('a served orphaned stays orphaned until done or closed, and turns nothing red', () => {
    const orphaned = vectors.filter((v) => v.receipt.state === 'orphaned');
    expect(orphaned.length).toBeGreaterThanOrEqual(3);
    for (const vector of orphaned) {
      const shown = receiptStateAt(vector.receipt, vector.now);
      expect(shown, vector.name).toBe(vector.receipt.closedAs === null ? 'orphaned' : 'closed');
      expect(isRedReceiptState(shown)).toBe(false);
    }
  });

  it('a time on another AEDT day carries its date (R4 review r1, finding 3)', () => {
    expect(receiptTime(Date.UTC(2026, 11, 3, 12, 50), Date.UTC(2026, 11, 3, 13, 30))).toBe('Thu 3 Dec 23:50 AEDT');
    expect(receiptTime(Date.UTC(2026, 11, 3, 13, 50), Date.UTC(2026, 11, 3, 23, 0))).toBe('00:50 AEDT');
  });

  it('the face clock never runs behind the server read (R4 review r1, finding 4)', () => {
    expect(faceNow(1_000, 5_000)).toBe(5_000);
    expect(faceNow(9_000, 5_000)).toBe(9_000);
    expect(faceNow(9_000, undefined)).toBe(9_000);
    expect(faceNow(9_000, null)).toBe(9_000);
  });

  it('red is late and no-receiver only', () => {
    expect(RECEIPT_STATES.filter(isRedReceiptState)).toEqual(['no-receiver', 'late']);
    expect(isRedReceiptState('escalated')).toBe(false);
  });

  it('an unknown token never reaches the label', () => {
    const vector = vectors.find((v) => v.state === 'escalated') as IVector;
    expect(receiptLabel(vector.receipt, vector.context, vector.now).label).not.toContain('escalated');
  });
});

describe('mission receipts: the receipt text grammar (design §2)', () => {
  it.each([
    ['received; doing X; tracked on Y', null],
    ['  padded  ', null],
    ['x'.repeat(500), null],
  ])('accepts %j', (text, refusal) => {
    expect(receiptTextRefusal(text)).toBe(refusal);
  });

  it.each([
    ['', 'receipt is empty after trim; it must hold 1..500 characters'],
    ['   ', 'receipt is empty after trim; it must hold 1..500 characters'],
    ['x'.repeat(501), 'receipt is 501 characters after trim; it must hold 1..500'],
    ['two\nlines', 'receipt holds a control character or a line break; it must be one line of plain text'],
    ['tab\there', 'receipt holds a control character or a line break; it must be one line of plain text'],
    [RECEIPT_PLACEHOLDER, 'receipt is the placeholder "<what you will do>"; replace it with what you will do'],
    [` ${RECEIPT_PLACEHOLDER} `, 'receipt is the placeholder "<what you will do>"; replace it with what you will do'],
  ])('refuses %j and says what it measured', (text, refusal) => {
    expect(receiptTextRefusal(text)).toBe(refusal);
  });
});

describe('mission receipts: pin rules (design §2)', () => {
  const now = Date.UTC(2026, 11, 3, 23, 0, 0);
  const day = 86_400_000;

  it('accepts a pin up to 14 days ahead', () => {
    expect(pinUntilRefusal(now + 1, now)).toBeNull();
    expect(pinUntilRefusal(now + 14 * day, now)).toBeNull();
  });

  it('refuses a pin at or before now, and past 14 days, naming both times', () => {
    expect(pinUntilRefusal(now, now)).toBe('until is 2026-12-03T23:00:00.000Z, not after now (2026-12-03T23:00:00.000Z)');
    expect(pinUntilRefusal(now + 14 * day + 1, now))
      .toBe('until is 2026-12-17T23:00:00.001Z, past the 14-day limit (2026-12-17T23:00:00.000Z); pin again later to renew');
  });

  it('checks the tool and the reason', () => {
    expect(pinFieldsRefusal('release-tool v1.2', undefined)).toBeNull();
    expect(pinFieldsRefusal('release-tool', 'holds the item')).toBeNull();
    expect(pinFieldsRefusal('bad/tool', undefined)).toBe('tool is "bad/tool"; it must be 1..40 of A-Z a-z 0-9 . _ space -');
    expect(pinFieldsRefusal('x'.repeat(41), undefined)).toContain('it must be 1..40');
    expect(pinFieldsRefusal('tool', 'r'.repeat(201))).toBe('reason is 201 characters after trim; it must hold 1..200');
    expect(pinFieldsRefusal('tool', 'a\nb')).toContain('one line');
  });
});

describe('mission receipts: the mode (off | warn | block, default warn)', () => {
  it('reads unset as warn and a bad value as warn with the problem', () => {
    expect(parseReceiptMode(null)).toEqual({ mode: 'warn', problem: null });
    expect(parseReceiptMode(' block ')).toEqual({ mode: 'block', problem: null });
    expect(parseReceiptMode('off')).toEqual({ mode: 'off', problem: null });
    expect(parseReceiptMode('strict')).toEqual({ mode: 'warn', problem: 'mission.receipt.mode is "strict", not off, warn, block; receipts run at warn' });
  });

  it('refuses a config write that is not a mode, and ignores other keys', () => {
    expect(receiptModeValueRefusal('mission.receipt.mode', 'warn')).toBeNull();
    expect(receiptModeValueRefusal('mission.receipt.mode', 'yes')).toBe('mission.receipt.mode must be off, warn, block, got "yes"');
    expect(receiptModeValueRefusal('mission.opener.mode', 'yes')).toBeNull();
  });
});

// mc-receipts R8: the fold rule and its wording, from the vectors the phone copies byte for byte.
describe('mission receipts: answers of deleted workspaces fold into one line (R8)', () => {
  const folds = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/mission-receipt-folds.json'), 'utf8')) as {
    fold: Array<{ name: string; now: number; receipt: IMissionAnswerReceipt; folded: boolean }>;
    line: Array<{ answers: number; workspaces: number; text: string }>;
    totals: Array<{
      name: string;
      orphanedTotal: number | null;
      orphanedByWorkspace: Array<{ workspaceId: string; count: number }> | null;
      served: string[];
      line: string | null;
      groups: Array<{ workspaceId: string; count: number; shown: number; heading: string; cut: string | null }>;
    }>;
  };

  it.each(folds.fold.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(isDeletedWorkspaceAnswer(vector.receipt, vector.now)).toBe(vector.folded);
  });

  it.each(folds.line.map((vector) => [vector.text, vector] as const))('%s', (_text, vector) => {
    expect(deletedWorkspacesLine(vector.answers, vector.workspaces)).toBe(vector.text);
  });

  // Review r1, F1: the line and the groups from the served totals, never from the rows the slim snapshot served.
  it.each(folds.totals.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(deletedWorkspacesFold(vector, vector.served)).toEqual({ line: vector.line, groups: vector.groups });
  });

  it('the vectors fold and keep, and name one and many', () => {
    expect(folds.fold).toHaveLength(9);
    expect(folds.fold.filter((vector) => vector.folded)).toHaveLength(4);
    expect(folds.line).toHaveLength(3);
    expect(folds.totals).toHaveLength(9);
  });
});

describe('a held line\'s step (R2d)', () => {
  it('names the cause of each inbox hold: the refusal count, the 24 h age, or the paste', () => {
    expect(heldStepOutcome('agent-busy (30 refusals)')).toBe('held:refusals-30');
    expect(heldStepOutcome('never ready (undelivered after 24 h)')).toBe('held:undelivered-24h');
    expect(heldStepOutcome('agent-busy (undelivered after 24 h)')).toBe('held:undelivered-24h');
    expect(heldStepOutcome('transport-uncertain:invented error')).toBe('held:transport-uncertain');
    expect(heldStepOutcome('stranded-in-composer')).toBe('held:stranded-in-composer');
    expect(heldStepOutcome('target-not-agent')).toBe('held:target-not-agent');
    expect(heldStepOutcome('invented reason')).toBe('held:other');
    expect(heldStepOutcome(null)).toBe('held:other');
  });

  it('says each cause in words, never the token; an unknown cause and any other outcome read neutrally', () => {
    expect(heldStepWords('held:refusals-30')).toBe('the tab refused it 30 times');
    expect(heldStepWords('held:undelivered-24h')).toBe('the tab was not ready within 24 h');
    for (const cause of ['transport-uncertain', 'stranded-in-composer', 'target-not-agent', 'other', 'toString', 'invented']) {
      const words = heldStepWords(`held:${cause}`) as string;
      expect(words, cause).toMatch(/^[a-z]/);
      expect(words, cause).not.toContain(cause);
    }
    expect(heldStepWords('held:toString')).toBe('the inbox held it');
    expect(heldStepWords('queued:inbox-1')).toBeNull();
    expect(heldStepWords('dropped:count-zero')).toBeNull();
  });
});
