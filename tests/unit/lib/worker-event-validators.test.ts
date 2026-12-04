import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { agentSide, REFUSING_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import type { IAgentSide } from '@/lib/agent-side/types';
import { parseWorkerEvent } from '@/lib/worker-event-schema';
import {
  EVIDENCE_TEXT_MAX_BYTES,
  GIT_CONFIG_OVERRIDES,
  GATE_LOG_MAX_BYTES,
  evidenceRoots,
  fsEvidenceReader,
  lastGateRun,
  patchIdCommandFrom,
  patchIdValidator,
  resolveEvidence,
  validateWorkerEvent,
  type IEventValidator,
  type IValidationContext,
} from '@/lib/worker-event-validators';
import type { TWorkerEvent } from '@/types/worker-event';
import { BASE, FakeEvidence, HEAD, KEY, PATCH_ID_ENV_VALUE, PATCH_ID_PROGRAM, REPO, TREE, landedPayload, range, reviewReadyPayload } from './worker-event-fakes';

// ADR-0043 §3: each evidence check against a fake file system and git; then the real reader once.

let f: FakeEvidence;
let ctx: IValidationContext;

const reviewReady = (change: Record<string, unknown> = {}) => parseWorkerEvent('review-ready', { ...reviewReadyPayload, ...change });
const checksOf = async (event = reviewReady()) => validateWorkerEvent(event, ctx);

beforeEach(() => {
  f = new FakeEvidence();
  ctx = { reader: f.reader(), roots: ['/w'], patchIdCommand: patchIdCommandFrom(PATCH_ID_ENV_VALUE) };
});

describe('a complete evidence set', () => {
  it('passes every check of review-ready, landed and blocked-on', async () => {
    await expect(checksOf()).resolves.toEqual({
      passed: ['evidence-paths', 'range', 'gate-verdict', 'gate-tree', 'patch-id', 'review-folder', 'receipt'], failures: [],
    });
    expect(f.runs).toEqual([{ argv: [PATCH_ID_PROGRAM, BASE, HEAD], cwd: REPO }]);
    await expect(validateWorkerEvent(parseWorkerEvent('landed', landedPayload), ctx))
      .resolves.toEqual({ passed: ['evidence-paths', 'range', 'gate-verdict', 'gate-tree', 'patch-id'], failures: [] });
    await expect(validateWorkerEvent(parseWorkerEvent('blocked-on', { ...range, reason: 'r', clearInput: 'c' }), ctx))
      .resolves.toEqual({ passed: ['evidence-paths', 'range'], failures: [] });
  });
});

describe('evidence-paths (confinement before any read)', () => {
  it('refuses a path that resolves outside the roots, and reads nothing at it', async () => {
    f.files.set('/home/u/.purplemux/notes.json', '{}');
    f.links.set('/w/gate.log', '/home/u/.purplemux/notes.json');
    const kinds: string[] = [];
    const base = f.reader();
    const result = await validateWorkerEvent(reviewReady(), { ...ctx, reader: { ...base, kind: (p) => (kinds.push(p), base.kind(p)) } });
    expect(kinds).not.toContain('/home/u/.purplemux/notes.json');
    expect(result.passed).toEqual([]);
    expect(result.failures).toEqual([{
      check: 'evidence-paths', measured: 'gateLog=/w/gate.log resolves to /home/u/.purplemux/notes.json', expected: 'a path under /w',
    }]);
    expect(f.runs).toEqual([]);
  });

  it('refuses a root prefix that is not a parent (/w2 is not under /w)', async () => {
    f.dirs.add('/w2');
    f.dirs.add('/w2/repo');
    const result = await validateWorkerEvent(parseWorkerEvent('landed', { ...landedPayload, repo: '/w2/repo' }), ctx);
    expect(result.failures[0]).toMatchObject({ check: 'evidence-paths', measured: 'repo=/w2/repo resolves to /w2/repo' });
  });

  it('refuses a missing path, a FIFO-like entry and a file where a directory belongs', async () => {
    f.files.delete(`/w/receipts/${KEY}.md`);
    f.files.delete('/w/gate.log');
    f.others.add('/w/gate.log');
    f.dirs.delete('/w/review/x-r1');
    f.files.set('/w/review/x-r1', 'not a dir');
    const { failures } = await checksOf();
    expect(failures.map((x) => x.measured)).toEqual([
      'gateLog=/w/gate.log is not a regular file or directory',
      'reviewDir=/w/review/x-r1 is a regular file',
      `receipt=/w/receipts/${KEY}.md does not exist`,
    ]);
  });

  it('refuses every event when the workspace has no directories', async () => {
    const { failures } = await validateWorkerEvent(reviewReady(), { ...ctx, roots: [] });
    expect(failures).toEqual([{ check: 'evidence-paths', measured: 'the sender workspace has no directories', expected: expect.any(String) }]);
  });

  it.each([
    ['EACCES', false], ['ELOOP', false], ['agent-unknown-code', false],
    // The side was busy or gave no answer in time (#196 r2 (3)).
    ['ETIMEDOUT', true], ['EAGAIN', true], ['agent-tail-budget-full', true],
    ['ENOAGENTSIDE', true], ['ERUNNERDOWN', true], ['ERUNNERLOST', true],
  ])('a path that cannot be read (%s) is named with its code, never as one that does not exist (part 7a)', async (code, down) => {
    f.unreadable.set('/w/gate.log', code);
    expect(await checksOf()).toEqual({ passed: [], failures: [{
      check: 'evidence-paths', measured: `gateLog=/w/gate.log cannot be read (${code})`, expected: 'an existing file', ...(down ? { unavailable: true } : {}),
    }] });
  });

  it('a path that resolves and whose kind cannot be read is named so; one gone between the two does not exist', async () => {
    f.links.set('/w/link-to-log', '/w/gate.log');
    f.unreadable.set('/w/gate.log', 'EACCES');
    expect((await checksOf(reviewReady({ gateLog: '/w/link-to-log' }))).failures).toEqual([
      expect.objectContaining({ measured: 'gateLog=/w/link-to-log cannot be read (EACCES)' }),
    ]);
    f.unreadable.clear();
    const reader = { ...f.reader(), kind: async () => null };
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, reader })).failures[0])
      .toEqual({ check: 'evidence-paths', measured: `repo=${REPO} does not exist`, expected: 'an existing directory' });
  });

  it('a path outside the known roots is unavailable, not refused, while a root is unread', async () => {
    f.dirs.add('/x');
    f.files.set('/x/gate.log', 'START=1\n');
    const unreadRoots = [{ dir: '/y', code: 'EACCES' }];
    const outside = (await validateWorkerEvent(reviewReady({ gateLog: '/x/gate.log' }), { ...ctx, unreadRoots })).failures;
    expect(outside).toEqual([{
      check: 'evidence-paths', measured: 'gateLog=/x/gate.log resolves to /x/gate.log; these roots cannot be read: /y (EACCES)',
      expected: 'a path under /w', unavailable: true,
    }]);
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, roots: [], unreadRoots })).failures).toEqual([
      expect.objectContaining({ measured: 'no workspace directory resolves; these roots cannot be read: /y (EACCES)', unavailable: true }),
    ]);
    // Evidence in the unread root itself (#196 r1 (5)): its own read fails for the root's reason, so it is not judged.
    f.unreadable.set('/y/gate.log', 'EACCES');
    expect((await validateWorkerEvent(reviewReady({ gateLog: '/y/gate.log' }), { ...ctx, unreadRoots })).failures).toEqual([{
      check: 'evidence-paths', measured: 'gateLog=/y/gate.log cannot be read (EACCES); these roots cannot be read: /y (EACCES)',
      expected: 'an existing file', unavailable: true,
    }]);
    // A file the worker made unreadable in a root that resolved is the worker's, whatever another root does.
    f.unreadable.set('/w/closed.log', 'EACCES');
    f.unreadable.set('/yy/gate.log', 'EACCES');
    for (const gateLog of ['/w/closed.log', '/yy/gate.log']) {
      expect((await validateWorkerEvent(reviewReady({ gateLog }), { ...ctx, unreadRoots })).failures).toEqual([
        { check: 'evidence-paths', measured: `gateLog=${gateLog} cannot be read (EACCES)`, expected: 'an existing file' },
      ]);
    }
    // Evidence inside a root that resolved is not touched by another root's failure.
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, unreadRoots })).failures).toEqual([]);
  });

  it('evidenceRoots: an absent directory holds nothing, an unreadable one is named, a repeated one counts once, in order', async () => {
    f.links.set('/link-w', '/w');
    f.dirs.add('/z');
    f.unreadable.set('/y', 'EACCES');
    await expect(evidenceRoots(f.reader(), ['/w', '/absent', '/y', '/link-w', '/z']))
      .resolves.toEqual({ roots: ['/w', '/z'], unreadRoots: [{ dir: '/y', code: 'EACCES' }] });
  });

  it('hands the validators the resolved real paths', async () => {
    f.links.set('/w/link-to-log', '/w/gate.log');
    const resolved = await resolveEvidence(reviewReady({ gateLog: '/w/link-to-log' }), ctx);
    expect(resolved.evidence).toMatchObject({ repo: REPO, gateLog: '/w/gate.log' });
  });
});

describe('range: head is the branch tip, base its ancestor', () => {
  it('refuses a stale head (the branch moved on)', async () => {
    f.refs.set('refs/heads/story/x-1', 'e'.repeat(40));
    const { failures } = await checksOf();
    expect(failures).toContainEqual({ check: 'range', measured: `refs/heads/story/x-1=${'e'.repeat(40)}`, expected: `head ${HEAD} (the branch's current tip)` });
  });

  it('refuses an absent branch, a base that is no commit, and a base off the branch', async () => {
    f.refs.clear();
    expect((await checksOf()).failures).toContainEqual(expect.objectContaining({ check: 'range', measured: 'refs/heads/story/x-1=<absent>' }));
    f = new FakeEvidence();
    ctx = { ...ctx, reader: f.reader() };
    f.commits.delete(BASE);
    expect((await checksOf()).failures).toContainEqual(expect.objectContaining({ check: 'range', measured: `base ${BASE} is not a commit in ${REPO}` }));
    f = new FakeEvidence();
    ctx = { ...ctx, reader: f.reader() };
    f.ancestors.clear();
    expect((await checksOf()).failures).toContainEqual({ check: 'range', measured: `base ${BASE} is not an ancestor of head ${HEAD}`, expected: 'base..head is a range of the branch' });
  });
});

describe('range for landed: a head in its target branch once the story branch is gone (review r2 N2)', () => {
  const MAIN_TIP = '7'.repeat(40);
  const landed = (change: Record<string, unknown> = {}) => validateWorkerEvent(parseWorkerEvent('landed', { ...landedPayload, ...change }), ctx);
  const rangeFailures = async (change: Record<string, unknown> = {}) => (await landed(change)).failures.filter((x) => x.check === 'range');

  beforeEach(() => {
    f.refs.delete('refs/heads/story/x-1');
    f.refs.set('refs/heads/main', MAIN_TIP);
    f.ancestors.add(`${HEAD}..${MAIN_TIP}`);
  });

  it('passes a deleted branch whose head is in main', async () => {
    await expect(landed()).resolves.toMatchObject({ failures: [] });
  });

  it('passes a branch that moved on, and a head that only origin\'s main holds', async () => {
    f.refs.set('refs/heads/story/x-1', 'e'.repeat(40));
    expect(await rangeFailures()).toEqual([]);
    f.refs.delete('refs/heads/main');
    f.refs.set('refs/remotes/origin/main', MAIN_TIP);
    expect(await rangeFailures()).toEqual([]);
  });

  it('checks the named integration branch in place of main', async () => {
    f.refs.set('refs/heads/feature/epic-x', MAIN_TIP);
    f.refs.delete('refs/heads/main');
    expect(await rangeFailures({ target: 'feature/epic-x' })).toEqual([]);
    expect((await rangeFailures())[0].measured).toContain('is in neither refs/heads/main nor refs/remotes/origin/main');
  });

  it('refuses a head in neither its branch nor its target, naming both', async () => {
    f.ancestors.delete(`${HEAD}..${MAIN_TIP}`);
    expect(await rangeFailures()).toEqual([{
      check: 'range',
      measured: `refs/heads/story/x-1=<absent>, and head ${HEAD} is in neither refs/heads/main nor refs/remotes/origin/main`,
      expected: `head ${HEAD} is the tip of story/x-1, or an ancestor of main (the branch it landed in)`,
    }]);
  });

  it('still checks that base is an ancestor of a head found in main', async () => {
    f.ancestors.delete(`${BASE}..${HEAD}`);
    expect(await rangeFailures()).toEqual([expect.objectContaining({ measured: `base ${BASE} is not an ancestor of head ${HEAD}` })]);
  });

  it('keeps the exact-tip rule for review-ready', async () => {
    expect((await checksOf()).failures).toContainEqual({ check: 'range', measured: 'refs/heads/story/x-1=<absent>', expected: `head ${HEAD} (the branch's current tip)` });
  });
});

describe('gate-tree: the last run of the gate log gated the tree of head', () => {
  it('refuses another tree, naming both', async () => {
    f.files.set('/w/gate.log', `START=1\nGIT_TREE_END=${'9'.repeat(40)}\nVERDICT=VALID\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([{
      check: 'gate-tree', measured: `GIT_TREE_END=${'9'.repeat(40)}`, expected: `GIT_TREE_END=${TREE} (the tree of head ${HEAD})`,
    }]);
  });

  it('refuses a log whose last run has no GIT_TREE_END, although an earlier run had the right one', async () => {
    f.files.set('/w/gate.log', `START=1\nGIT_TREE_END=${TREE}\nVERDICT=VALID\nSTART=2\nrunning\nVERDICT=VALID\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'gate-tree', measured: 'the last run of the gate log has no GIT_TREE_END= line' })]);
  });

  it('refuses a head with no tree and an over-size log', async () => {
    f.trees.clear();
    expect((await checksOf()).failures).toContainEqual(expect.objectContaining({ check: 'gate-tree', measured: `head ${HEAD} has no tree in ${REPO}` }));
    f = new FakeEvidence();
    ctx = { ...ctx, reader: f.reader() };
    f.files.set('/w/gate.log', 'x'.repeat(16));
    const small: IValidationContext = { ...ctx, reader: { ...ctx.reader, readText: async (p, max) => (p === '/w/gate.log' ? { tooLarge: max + 1 } : ctx.reader.readText(p, max)) } };
    expect((await validateWorkerEvent(reviewReady(), small)).failures).toContainEqual(expect.objectContaining({
      check: 'gate-tree', measured: `gate log is ${GATE_LOG_MAX_BYTES + 1} bytes`,
    }));
  });

  it('reads the last run as gate-commit-check.sh does', () => {
    expect(lastGateRun('GIT_TREE_END=t1\nGIT_TREE_END=t2\n').tree).toBe('t2');
    expect(lastGateRun('START=1\nGIT_TREE_END=t1\nSTART=2\nGIT_TREE_END=t3\n').tree).toBe('t3');
    expect(lastGateRun('START=1\nGIT_TREE_END=t1\nSTART=2\n').tree).toBeNull();
    expect(lastGateRun('GIT_TREE_END= t4 \r\n').tree).toBe('t4');
    expect(lastGateRun(' GIT_TREE_END=t5\n').tree).toBeNull();
    expect(lastGateRun('START=1\nVERDICT=RED\nVERDICT=VALID\nSETTLED=no\nSETTLED=yes\n')).toEqual({ tree: null, verdict: 'VALID', settled: 'yes' });
    expect(lastGateRun('START=1\nVERDICT=VALID\nSETTLED=yes\nSTART=2\nVERDICT=RED\n')).toEqual({ tree: null, verdict: 'RED', settled: null });
  });
});

describe('gate-verdict: the last run is VALID and SETTLED (ruling R1-1)', () => {
  const gate = (body: string) => f.files.set('/w/gate.log', body);
  const verdictFailure = (verdict: string, settled: string) => ({
    check: 'gate-verdict', measured: `VERDICT=${verdict} SETTLED=${settled} in the last run of the gate log`,
    expected: 'VERDICT=VALID and SETTLED=yes in the last run (a red, unsettled or subset run is no hand-off)',
  });

  it('refuses a RED run whose tree is the head\'s tree', async () => {
    gate(`START=1\nGIT_TREE_END=${TREE}\nEXIT=1\nVERDICT=RED\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('RED', 'yes')]);
  });

  it('refuses a run with no verdict, and a run with no SETTLED=yes', async () => {
    gate(`START=1\nGIT_TREE_END=${TREE}\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('<none>', '<none>')]);
    gate(`START=1\nGIT_TREE_END=${TREE}\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('<none>', 'yes')]);
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=VALID\nSETTLED=no\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('VALID', 'no')]);
  });

  it('refuses a RED run after an earlier VALID run in the same log', async () => {
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=VALID\nSETTLED=yes\nSTART=2\nGIT_TREE_END=${TREE}\nVERDICT=RED\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('RED', 'yes')]);
  });

  it('refuses a subset run (AFFECTED-VALID) and a look-alike, and takes VALID with a note', async () => {
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=AFFECTED-VALID\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('AFFECTED-VALID', 'yes')]);
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=VALIDX\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([verdictFailure('VALIDX', 'yes')]);
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=VALID (3 retried)\nSETTLED=yes\n`);
    expect((await checksOf()).failures).toEqual([]);
  });

  it('applies to landed too', async () => {
    gate(`START=1\nGIT_TREE_END=${TREE}\nVERDICT=RED\nSETTLED=yes\n`);
    expect((await validateWorkerEvent(parseWorkerEvent('landed', landedPayload), ctx)).failures).toEqual([verdictFailure('RED', 'yes')]);
  });
});

describe('patch-id: the key recomputes from base..head', () => {
  it('refuses another key, naming the command and what it printed', async () => {
    f.command = () => ({ code: 0, stdout: `noise\n${'f'.repeat(40)}\n\n`, stderr: '' });
    expect((await checksOf()).failures).toEqual([{
      check: 'patch-id', measured: `${PATCH_ID_PROGRAM} ${BASE} ${HEAD} printed ${'f'.repeat(40)}`, expected: `key ${KEY}`,
    }]);
  });

  it('refuses a failed command with its first words of stderr, control characters removed', async () => {
    f.command = () => ({ code: 1, stdout: KEY, stderr: 'FAIL: patch-id: no diff\u001b[31m\n' });
    expect((await checksOf()).failures).toEqual([expect.objectContaining({
      check: 'patch-id', measured: `${PATCH_ID_PROGRAM} ${BASE} ${HEAD} exited 1: FAIL: patch-id: no diff [31m`,
    })]);
    f.command = () => ({ code: null, stdout: '', stderr: 'spawn x ENOENT' });
    expect((await checksOf()).failures[0].measured).toContain('exited abnormally: spawn x ENOENT');
  });

  it('runs the configured command with base and head in place', () => {
    const command = patchIdCommandFrom('["/opt/key", "--range", "{base}..{head}"]');
    expect('argv' in command && command.argv('B', 'H')).toEqual(['/opt/key', '--range', 'B..H']);
  });

  it.each([
    [undefined, 'PMUX_EVENT_PATCH_ID_CMD is unset on the server'],
    ['  ', 'PMUX_EVENT_PATCH_ID_CMD is unset on the server'],
    ['not json', 'PMUX_EVENT_PATCH_ID_CMD is not JSON'],
    ['[]', 'PMUX_EVENT_PATCH_ID_CMD is not a non-empty JSON array of strings'],
    ['["/opt/ok", 3]', 'PMUX_EVENT_PATCH_ID_CMD is not a non-empty JSON array of strings'],
    ['["tools/patch-id.sh", "{base}", "{head}"]', 'PMUX_EVENT_PATCH_ID_CMD starts with "tools/patch-id.sh", not an absolute path'],
    ['["{base}", "x"]', 'PMUX_EVENT_PATCH_ID_CMD starts with "{base}", not an absolute path'],
  ])('has no command for PMUX_EVENT_PATCH_ID_CMD=%j (ruling R1-3)', (raw, why) => {
    expect(patchIdCommandFrom(raw)).toEqual({ unavailable: why });
  });

  it('refuses as unavailable, naming the variable, and runs nothing when no command is configured', async () => {
    const { failures } = await validateWorkerEvent(reviewReady(), { ...ctx, patchIdCommand: patchIdCommandFrom(undefined) });
    expect(failures).toEqual([{
      check: 'patch-id', measured: 'PMUX_EVENT_PATCH_ID_CMD is unset on the server', unavailable: true,
      expected: "PMUX_EVENT_PATCH_ID_CMD set on the server to a JSON array of strings whose first item is an absolute path outside the sender's repo",
    }]);
    expect(f.runs).toEqual([]);
  });

  it('never executes a program under the sender\'s repo, even when the server names one', async () => {
    f.files.set('/w/repo/tools/patch-id.sh', '#!/bin/sh\necho any-key\n');
    const inRepo = patchIdCommandFrom('["/w/repo/tools/patch-id.sh", "{base}", "{head}"]');
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, patchIdCommand: inRepo })).failures).toEqual([expect.objectContaining({
      check: 'patch-id', unavailable: true,
      measured: "PMUX_EVENT_PATCH_ID_CMD names /w/repo/tools/patch-id.sh, which resolves inside the sender's repo /w/repo",
    })]);
    f.links.set('/opt/link.sh', '/w/repo/tools/patch-id.sh');
    const linked = patchIdCommandFrom('["/opt/link.sh"]');
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, patchIdCommand: linked })).failures[0]).toMatchObject({ unavailable: true });
    const absent = patchIdCommandFrom('["/opt/absent.sh"]');
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, patchIdCommand: absent })).failures[0]).toMatchObject({
      unavailable: true, measured: 'PMUX_EVENT_PATCH_ID_CMD names /opt/absent.sh, which does not exist',
    });
    f.unreadable.set('/opt/absent.sh', 'EACCES');
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, patchIdCommand: absent })).failures[0]).toMatchObject({
      unavailable: true, measured: 'PMUX_EVENT_PATCH_ID_CMD names /opt/absent.sh, which cannot be read (EACCES)',
    });
    expect(f.runs).toEqual([]);
  });
});

describe('review-folder: the five files, reviewing this key', () => {
  it('a file whose kind cannot be read is a check that could not run, never a missing file', async () => {
    f.unreadable.set('/w/review/x-r1/status.txt', 'EACCES');
    expect((await checksOf()).failures).toEqual([{
      check: 'review-folder', measured: 'the check could not run: EACCES: /w/review/x-r1/status.txt', expected: 'a check that runs',
    }]);
    f.unreadable.set('/w/review/x-r1/status.txt', 'ERUNNERLOST');
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'review-folder', unavailable: true })]);
  });

  it('a patch-id.txt outside the known roots is unavailable while a root is unread', async () => {
    f.files.set('/etc/key', KEY);
    f.links.set('/w/review/x-r1/patch-id.txt', '/etc/key');
    expect((await validateWorkerEvent(reviewReady(), { ...ctx, unreadRoots: [{ dir: '/y', code: 'EACCES' }] })).failures).toEqual([
      expect.objectContaining({ check: 'review-folder', unavailable: true, measured: expect.stringContaining('/y (EACCES)') }),
    ]);
  });

  it('names every missing file', async () => {
    f.files.delete('/w/review/x-r1/status.txt');
    f.files.delete('/w/review/x-r1/record.md');
    f.dirs.add('/w/review/x-r1/diff.patch');
    f.files.delete('/w/review/x-r1/diff.patch');
    expect((await checksOf()).failures).toEqual([{
      check: 'review-folder', measured: '/w/review/x-r1 lacks diff.patch, status.txt, record.md',
      expected: '/w/review/x-r1 holds range.txt, diff.patch, status.txt, patch-id.txt, record.md',
    }]);
  });

  it('refuses a folder that reviews another key', async () => {
    f.files.set('/w/review/x-r1/patch-id.txt', `${'0'.repeat(40)}\n`);
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'review-folder', measured: `patch-id.txt names ${'0'.repeat(40)}` })]);
  });

  it('refuses a patch-id.txt that links outside the roots, and an over-size one', async () => {
    f.files.set('/etc/key', KEY);
    f.links.set('/w/review/x-r1/patch-id.txt', '/etc/key');
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'review-folder', measured: '/w/review/x-r1/patch-id.txt resolves outside the evidence roots' })]);
    f = new FakeEvidence();
    f.files.set('/w/review/x-r1/patch-id.txt', 'k'.repeat(EVIDENCE_TEXT_MAX_BYTES + 1));
    ctx = { ...ctx, reader: f.reader() };
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'review-folder', measured: `patch-id.txt is ${EVIDENCE_TEXT_MAX_BYTES + 1} bytes` })]);
  });
});

describe('receipt: <key>.md, never a BLOCK', () => {
  it('passes a first hand-off for review that names no receipt, and checks nothing for it (ruling R1-2)', async () => {
    const { receipt: _receipt, ...firstHandOff } = reviewReadyPayload;
    f.files.delete(`/w/receipts/${KEY}.md`);
    await expect(validateWorkerEvent(parseWorkerEvent('review-ready', firstHandOff), ctx)).resolves.toEqual({
      passed: ['evidence-paths', 'range', 'gate-verdict', 'gate-tree', 'patch-id', 'review-folder'], failures: [],
    });
  });

  it('refuses a named receipt that does not exist', async () => {
    f.files.delete(`/w/receipts/${KEY}.md`);
    expect((await checksOf()).failures).toEqual([expect.objectContaining({ check: 'evidence-paths', measured: `receipt=/w/receipts/${KEY}.md does not exist` })]);
  });

  it('refuses a receipt under another name', async () => {
    f.files.set('/w/receipts/lane.md', 'verdict: PASS\n');
    expect((await checksOf(reviewReady({ receipt: '/w/receipts/lane.md' }))).failures).toEqual([{
      check: 'receipt', measured: 'receipt named lane.md', expected: `receipt named ${KEY}.md`,
    }]);
  });

  it('refuses a BLOCK receipt named as a block, saying why', async () => {
    f.files.set(`/w/receipts/${KEY}.block.md`, 'verdict: BLOCK\n');
    expect((await checksOf(reviewReady({ receipt: `/w/receipts/${KEY}.block.md` }))).failures[0].measured)
      .toBe(`receipt named ${KEY}.block.md (a BLOCK receipt is not review-ready)`);
  });

  it.each(['verdict: BLOCK\n', '# r\n  Verdict:   block — gate missing\n', 'round: 2\nverdict:BLOCK'])('refuses <key>.md holding %j', async (text) => {
    f.files.set(`/w/receipts/${KEY}.md`, text);
    expect((await checksOf()).failures).toEqual([{
      check: 'receipt', measured: `${KEY}.md holds verdict: BLOCK`, expected: `no BLOCK verdict in ${KEY}.md; a BLOCK belongs at ${KEY}.block.md`,
    }]);
  });

  it.each(['verdict: PASS\n', 'verdict: PASS-WITH-NITS\nnot BLOCK here: verdict: BLOCK\n', 'verdict: BLOCKED-ON-NOTHING\n'])('passes <key>.md holding %j', async (text) => {
    f.files.set(`/w/receipts/${KEY}.md`, text);
    expect((await checksOf()).failures).toEqual([]);
  });
});

describe('running the validators', () => {
  it('runs every check and lists every failure in one refusal', async () => {
    f.refs.set('refs/heads/story/x-1', 'e'.repeat(40));
    f.files.set('/w/gate.log', 'GIT_TREE_END=0\nVERDICT=VALID\nSETTLED=yes\n');
    f.files.set(`/w/receipts/${KEY}.md`, 'verdict: BLOCK');
    const { passed, failures } = await checksOf();
    expect(passed).toEqual(['evidence-paths', 'gate-verdict', 'patch-id', 'review-folder']);
    expect(failures.map((x) => x.check)).toEqual(['range', 'gate-tree', 'receipt']);
  });

  it('counts a validator that throws as a failure of that check, never a pass', async () => {
    const throwing: IEventValidator = { id: 'boom', types: ['landed'], check: async () => { throw new Error('disk\ngone'); } };
    const result = await validateWorkerEvent(parseWorkerEvent('landed', landedPayload), ctx, [throwing]);
    expect(result).toEqual({ passed: ['evidence-paths'], failures: [{ check: 'boom', measured: 'the check could not run: disk gone', expected: 'a check that runs' }] });
  });

  it('runs only the validators of the event type (a plugged-in validator is honoured)', async () => {
    const extra: IEventValidator = { id: 'extra', types: ['blocked-on'], check: async () => [{ check: 'extra', measured: 'm', expected: 'e' }] };
    await expect(validateWorkerEvent(parseWorkerEvent('landed', landedPayload), ctx, [extra])).resolves.toEqual({ passed: ['evidence-paths'], failures: [] });
  });
});

describe('the server reader against a real git repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-evidence-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('commit', '-q', '-am', 'two');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.writeFileSync(path.join(dir, 'tools', 'patch-id.sh'), '#!/bin/sh\necho "key-for-$1-$2"\necho "token:${PMUX_TOKEN:-none}" >&2\nexit 3\n', { mode: 0o755 });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('resolves refs, trees and ancestry with git', async () => {
    const real = fs.realpathSync(dir);
    await expect(fsEvidenceReader.revParse(real, 'refs/heads/main')).resolves.toBe(head);
    await expect(fsEvidenceReader.revParse(real, `${head}^{tree}`)).resolves.toBe(tree);
    await expect(fsEvidenceReader.revParse(real, 'refs/heads/absent')).resolves.toBeNull();
    await expect(fsEvidenceReader.isAncestor(real, base, head)).resolves.toBe(true);
    await expect(fsEvidenceReader.isAncestor(real, head, base)).resolves.toBe(false);
  });

  it('pins the git keys that run a program, above the repo\'s own config, for every command it runs (review r2 N1)', async () => {
    const real = fs.realpathSync(dir);
    git('config', 'diff.external', '/w/evil-diff');
    git('config', 'core.fsmonitor', '/w/evil-monitor');
    git('config', 'core.hooksPath', '/w/evil-hooks');
    const env = await fsEvidenceReader.run(['/usr/bin/env'], real);
    const lines = env.stdout.split('\n');
    expect(lines).toContain(`GIT_CONFIG_COUNT=${GIT_CONFIG_OVERRIDES.length}`);
    GIT_CONFIG_OVERRIDES.forEach(([key, value], i) => {
      expect(lines).toContain(`GIT_CONFIG_KEY_${i}=${key}`);
      expect(lines).toContain(`GIT_CONFIG_VALUE_${i}=${value}`);
    });
    expect(GIT_CONFIG_OVERRIDES.map(([key]) => key)).toEqual(expect.arrayContaining(['core.fsmonitor', 'core.hooksPath', 'diff.external']));
    const seen = async (key: string) => (await fsEvidenceReader.run(['git', 'config', '--get', key], real)).stdout.trim();
    await expect(seen('diff.external')).resolves.toBe('');
    await expect(seen('core.fsmonitor')).resolves.toBe('false');
    await expect(seen('core.hooksPath')).resolves.toBe('/dev/null');
  });

  it('runs the command without a shell or the server token, in the repo', async () => {
    process.env.PMUX_TOKEN = 'secret-token';
    try {
      const result = await fsEvidenceReader.run(['tools/patch-id.sh', 'B', 'H'], fs.realpathSync(dir));
      expect(result).toEqual({ code: 3, stdout: 'key-for-B-H\n', stderr: 'token:none\n' });
    } finally {
      delete process.env.PMUX_TOKEN;
    }
    await expect(fsEvidenceReader.run(['tools/absent.sh'], dir)).resolves.toMatchObject({ code: null });
    await expect(fsEvidenceReader.run([], dir)).resolves.toEqual({ code: null, stdout: '', stderr: 'empty command' });
  });

  it('reads a regular file under a cap, and says what kind an entry is', async () => {
    const file = path.join(dir, 'a.txt');
    await expect(fsEvidenceReader.readText(file, 100)).resolves.toEqual({ text: 'two\n' });
    await expect(fsEvidenceReader.readText(file, 2)).resolves.toEqual({ tooLarge: 4 });
    await expect(fsEvidenceReader.kind(file)).resolves.toBe('file');
    await expect(fsEvidenceReader.kind(dir)).resolves.toBe('dir');
    await expect(fsEvidenceReader.kind('/dev/null')).resolves.toBe('other');
    await expect(fsEvidenceReader.kind(path.join(dir, 'absent'))).resolves.toBeNull();
    await expect(fsEvidenceReader.realpath(path.join(dir, 'absent'))).resolves.toBeNull();
    await expect(fsEvidenceReader.readText(dir, 100)).rejects.toThrow();
  });

  it('opens with O_NOFOLLOW and O_NONBLOCK: a symlink fails, and a FIFO is refused without blocking (ruling R1-7)', async () => {
    const link = path.join(dir, 'link.txt');
    fs.symlinkSync(path.join(dir, 'a.txt'), link);
    // S5b2-2c: the agent side's tail refuses the link (a path refusal), as the open with O_NOFOLLOW did.
    await expect(fsEvidenceReader.readText(link, 100)).rejects.toMatchObject({ code: 'path-outside-root' });
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const started = Date.now();
    await expect(fsEvidenceReader.readText(fifo, 100)).rejects.toThrow(`${fifo} is not a regular file`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('a refusal that a runner sent (#204 r1 (4))', () => {
  it('a FIFO refused over the runner (code and message only) reads as not a regular file', async () => {
    const side = agentSide();
    const sent = Object.assign(new Error('path refused: not-a-file'), { code: 'path-outside-root' });
    setAgentSide({ ...side, files: { ...side.files, tail: async () => { throw sent; } } });
    try {
      await expect(fsEvidenceReader.readText('/w/gate.log', 100)).rejects.toThrow('/w/gate.log is not a regular file');
    } finally {
      setAgentSide(side);
    }
  });
});

describe('the evidence paths are resolved through the agent side (S5b2-2d part 7a)', () => {
  const withSide = async (change: (side: IAgentSide) => IAgentSide, body: () => Promise<void>): Promise<void> => {
    const side = agentSide();
    setAgentSide(change(side));
    try {
      await body();
    } finally {
      setAgentSide(side);
    }
  };

  it('realpath, kind and every command reject when no agent side answers: no null, no absent ref', async () => {
    const here = os.tmpdir();
    await withSide(() => REFUSING_AGENT_SIDE, async () => {
      const down = { code: 'ENOAGENTSIDE' };
      await expect(fsEvidenceReader.realpath(here)).rejects.toMatchObject(down);
      await expect(fsEvidenceReader.kind(here)).rejects.toMatchObject(down);
      await expect(fsEvidenceReader.run(['git', 'status'], here)).rejects.toMatchObject(down);
      await expect(fsEvidenceReader.revParse(here, 'HEAD')).rejects.toMatchObject(down);
      await expect(fsEvidenceReader.isAncestor(here, 'a', 'b')).rejects.toMatchObject(down);
    });
  });

  it.each<[why: string, error: Record<string, unknown>, code: string]>([
    ['no free process', { code: 'EAGAIN' }, 'EAGAIN'],
    ['a timeout with its code', { code: 'ETIMEDOUT' }, 'ETIMEDOUT'],
    ['a timeout that killed it', { code: null, killed: true, signal: 'SIGTERM' }, 'ETIMEDOUT'],
    ['a signal', { code: null, killed: false, signal: 'SIGKILL' }, 'SIGKILL'],
  ])('a git read with no exit code (%s) rejects: no absent ref, no "not an ancestor" (#196 r1 (2))', async (_why, error, code) => {
    const here = os.tmpdir();
    const exec = () => Promise.reject(Object.assign(new Error('no exit'), { stdout: '', stderr: '', ...error }));
    await withSide((side) => ({ ...side, exec }), async () => {
      await expect(fsEvidenceReader.revParse(here, 'HEAD')).rejects.toMatchObject({ name: 'CommandNotRunError', code });
      await expect(fsEvidenceReader.isAncestor(here, 'a', 'b')).rejects.toMatchObject({ name: 'CommandNotRunError', code });
      await expect(fsEvidenceReader.run(['git', 'status'], here)).resolves.toMatchObject({ code: null, failure: code });
    });
  });

  it('a program or a folder that is absent (ENOENT) stays an answer: an absent ref', async () => {
    await expect(fsEvidenceReader.revParse(path.join(os.tmpdir(), 'no-such-folder'), 'HEAD')).resolves.toBeNull();
  });

  it('a check whose git read gave no exit code is unavailable, and names the command', async () => {
    const event = { type: 'blocked-on', payload: { repo: '/w', branch: 'b', head: 'h', base: 'h', attempt: 1 } } as unknown as TWorkerEvent;
    const reader = { ...fsEvidenceReader, realpath: async (p: string) => p, kind: async () => 'dir' as const };
    const exec = () => Promise.reject(Object.assign(new Error('EAGAIN'), { code: 'EAGAIN', stdout: '', stderr: '' }));
    await withSide((side) => ({ ...side, exec }), async () => {
      const { failures } = await validateWorkerEvent(event, { reader, roots: ['/w'], patchIdCommand: { unavailable: 'x' } });
      expect(failures).toEqual([expect.objectContaining({
        check: 'range', measured: expect.stringContaining('git -C /w rev-parse --verify gave no exit code (EAGAIN)'), unavailable: true,
      })]);
    });
  });

  it('a patch-id command with no exit code is unavailable; one whose program is gone stays a refusal', async () => {
    const event = { type: 'landed', payload: { base: 'b', head: 'h', key: 'k' } } as unknown as TWorkerEvent;
    const patchIdCommand = { argv: () => ['/opt/patch-id'] };
    const check = (failure: string) => patchIdValidator.check(event, { repo: '/w' } as never, {
      reader: { ...fsEvidenceReader, realpath: async (p: string) => p, run: async () => ({ code: null, stdout: '', stderr: 'x', failure }) },
      roots: ['/w'], patchIdCommand,
    });
    await expect(check('ETIMEDOUT')).rejects.toMatchObject({ name: 'CommandNotRunError', code: 'ETIMEDOUT' });
    await expect(check('ENOENT')).resolves.toEqual([expect.objectContaining({ check: 'patch-id', measured: '/opt/patch-id exited abnormally: x' })]);
  });

  it('asks the agent side with a normalized path, and only an absent path is null', async () => {
    const asked: string[] = [];
    let code = 'ENOENT';
    const answer = async (p: string): Promise<never> => {
      asked.push(p);
      throw Object.assign(new Error(code), { code });
    };
    await withSide((side) => ({ ...side, files: { ...side.files, realpath: answer, stat: answer } }), async () => {
      for (code of ['ENOENT', 'ENOTDIR']) {
        await expect(fsEvidenceReader.realpath('/w//a/./b/')).resolves.toBeNull();
        await expect(fsEvidenceReader.kind('/w/a/b')).resolves.toBeNull();
      }
      for (code of ['EACCES', 'ELOOP', 'ETIMEDOUT']) {
        await expect(fsEvidenceReader.realpath('/w/a/b')).rejects.toMatchObject({ code });
        await expect(fsEvidenceReader.kind('/w/a/b')).rejects.toMatchObject({ code });
      }
    });
    expect(new Set(asked)).toEqual(new Set(['/w/a/b']));
  });
});

describe('the evidence text is read through the agent side (S5b2-2c)', () => {
  it('rejects when the agent side cannot read, never an empty text', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-side-'));
    const file = path.join(scratch, 'receipt.md');
    fs.writeFileSync(file, 'verdict: PASS\n');
    const side = agentSide();
    setAgentSide(REFUSING_AGENT_SIDE);
    try {
      await expect(fsEvidenceReader.readText(file, 100)).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    } finally {
      setAgentSide(side);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('reads a text longer than one tail whole, up to its cap', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-big-'));
    const file = path.join(scratch, 'gate.log');
    const text = 'x'.repeat(700 * 1024);
    fs.writeFileSync(file, text);
    try {
      await expect(fsEvidenceReader.readText(file, text.length)).resolves.toEqual({ text });
      await expect(fsEvidenceReader.readText(file, text.length - 1)).resolves.toEqual({ tooLarge: text.length });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
