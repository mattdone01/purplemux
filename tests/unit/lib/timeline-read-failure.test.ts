import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { messageCountsFor, readMessageCountsAnswer } from '@/hooks/use-message-counts';
import { AGENT_SIDE_DOWN_CODES } from '@/lib/agent-side/refusing';
import {
  READ_FAILED,
  READ_FAILURE_LABEL_KEYS,
  isReadFailedBody,
  readFailureReason,
  readLoadOlderAnswer,
  type TReadFailureReason,
} from '@/lib/timeline-read-failure';

// later_timeline_empty_on_error (GATES, from #172 r1 Q3), the client half of PR1: a read failure reaches the face
// through a label map, never as the code; an older page that could not be read keeps the cursor and offers Retry; a
// count that could not be read keeps the counts the client had, never zero.

const ROOT = path.resolve(__dirname, '../../..');
const answer = (ok: boolean, status: number, body: unknown) => ({
  ok, status, json: async () => (body instanceof Error ? Promise.reject(body) : body),
});

describe('the label map of a read failure', () => {
  it('names the runner, a timeout and access; any other code, a non-string and an inherited key are unknown', () => {
    expect(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST', 'ETIMEDOUT', 'EAGAIN', 'EFSHUNG', 'EFSBUSY', 'EACCES', 'EPERM'].map(readFailureReason)).toEqual([
      'runner', 'runner', 'runner', 'timeout', 'timeout', 'timeout', 'timeout', 'access', 'access',
    ]);
    for (const code of ['EIO', 'unreadable', '', 'toString', '__proto__', 'constructor', 42, null, undefined]) {
      expect(readFailureReason(code)).toBe('unknown');
    }
  });

  it('every code of an agent side that could not take the call is the runner (#176 r1 (3)), from a module the browser can load', () => {
    expect([...AGENT_SIDE_DOWN_CODES].sort()).toEqual(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST']);
    for (const code of AGENT_SIDE_DOWN_CODES) expect(readFailureReason(code), code).toBe('runner');
    // the client bundles refusing.ts through this module: it may import types only, never a runtime module
    const imports = fs.readFileSync(path.join(ROOT, 'src/lib/agent-side/refusing.ts'), 'utf8').split('\n').filter((l) => /^import\b/.test(l));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line, line).toMatch(/^import type /);
    // and types.ts, for the lane codes: it imports nothing
    expect(fs.readFileSync(path.join(ROOT, 'src/lib/agent-side/types.ts'), 'utf8').split('\n').filter((l) => /^import\b/.test(l))).toEqual([]);
  });

  it('every reason has a label, and every label (and the sentence) is in all 11 locales', () => {
    const reasons: TReadFailureReason[] = ['runner', 'timeout', 'access', 'unknown'];
    expect(Object.keys(READ_FAILURE_LABEL_KEYS).sort()).toEqual([...reasons].sort());
    const locales = fs.readdirSync(path.join(ROOT, 'messages'));
    expect(locales).toHaveLength(11);
    for (const locale of locales) {
      const strings = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', locale, 'timeline.json'), 'utf8')) as Record<string, string>;
      for (const key of ['loadOlderFailed', ...Object.values(READ_FAILURE_LABEL_KEYS)]) {
        expect(typeof strings[key] === 'string' && strings[key].trim() !== '', `${locale}: ${key}`).toBe(true);
      }
    }
  });

  it('a read-failed body is only the contract\'s: its error word and a string code', () => {
    expect(isReadFailedBody({ error: READ_FAILED, code: 'ETIMEDOUT' })).toBe(true);
    for (const body of [{ error: READ_FAILED }, { error: READ_FAILED, code: 7 }, { error: 'Path not allowed' }, null, 'read-failed', Object.create({ error: READ_FAILED, code: 'EIO' })]) {
      expect(isReadFailedBody(body)).toBe(false);
    }
  });
});

describe('readLoadOlderAnswer: what the timeline does with an older page\'s answer', () => {
  it('an OK answer is a page', async () => {
    expect(await readLoadOlderAnswer(answer(true, 200, { entries: [] }))).toEqual({ kind: 'page', body: { entries: [] } });
  });

  it('a 503 read-failed is a failure with its reason; any other 5xx, or a body that does not parse, is unknown', async () => {
    expect(await readLoadOlderAnswer(answer(false, 503, { error: READ_FAILED, code: 'ERUNNERDOWN' }))).toEqual({ kind: 'failed', reason: 'runner' });
    expect(await readLoadOlderAnswer(answer(false, 503, { error: READ_FAILED, code: 'EIO' }))).toEqual({ kind: 'failed', reason: 'unknown' });
    expect(await readLoadOlderAnswer(answer(false, 500, { error: 'Internal Server Error' }))).toEqual({ kind: 'failed', reason: 'unknown' });
    expect(await readLoadOlderAnswer(answer(false, 502, new SyntaxError('Unexpected token <')))).toEqual({ kind: 'failed', reason: 'unknown' });
  });

  it('an OK answer whose body does not parse is a failure too, never an empty page', async () => {
    expect(await readLoadOlderAnswer(answer(true, 200, new SyntaxError('Unexpected end of JSON input')))).toEqual({ kind: 'failed', reason: 'unknown' });
  });

  it('a 4xx (a refused path, a bad cursor) is ignored, as before: no page and no Retry', async () => {
    for (const status of [400, 403, 404]) expect(await readLoadOlderAnswer(answer(false, status, { error: 'x' }))).toEqual({ kind: 'ignored' });
  });
});

describe('readMessageCountsAnswer: the counts the client takes from an answer', () => {
  const counts = { userCount: 2, assistantCount: 3, toolCount: 1, toolBreakdown: { Read: 1 } };

  it('an OK answer gives its counts; a 503 read-failed, another failure or a bad body gives none, so the last counts stay', async () => {
    expect(await readMessageCountsAnswer(answer(true, 200, counts))).toEqual(counts);
    expect(await readMessageCountsAnswer(answer(false, 503, { error: READ_FAILED, code: 'ERUNNERDOWN' }))).toBeNull();
    expect(await readMessageCountsAnswer(answer(false, 403, { error: 'Path not allowed' }))).toBeNull();
    expect(await readMessageCountsAnswer(answer(true, 200, new SyntaxError('bad')))).toBeNull();
    expect(await readMessageCountsAnswer(answer(true, 200, { error: READ_FAILED, code: 'EIO' }))).toBeNull();
  });

  it('the counts held are shown only for the transcript they came from (#176 r1 (1)): another session gets none', () => {
    const held = { jsonlPath: '/t/a.jsonl', counts };
    expect(messageCountsFor(held, '/t/a.jsonl')).toBe(counts);
    expect(messageCountsFor(held, '/t/b.jsonl')).toBeNull();
    expect(messageCountsFor(held, null)).toBeNull();
    expect(messageCountsFor(null, '/t/a.jsonl')).toBeNull();
  });

  it('the hook keeps counts with their path, only from a non-null answer, and returns them through the selector', () => {
    const hook = fs.readFileSync(path.join(ROOT, 'src/hooks/use-message-counts.ts'), 'utf8');
    expect(hook).toContain('.then((res) => readMessageCountsAnswer(res))');
    expect(hook).toContain('if (!cancelled && data) setHeld({ jsonlPath, counts: data });');
    expect(hook.match(/setHeld\(/g)).toHaveLength(1);
    expect(hook).toContain('  return messageCountsFor(held, jsonlPath);\n};');
  });
});
