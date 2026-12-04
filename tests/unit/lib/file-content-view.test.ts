import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type { IGitDiffFile } from '@/lib/parse-git-diff';
import {
  errorCodeOf,
  FILE_CONTENT_MAX_BYTES,
  fileCardKey,
  fileContentQuery,
  fileContentView,
  type IFileContentAnswer,
  type IFileContentUnavailable,
  type TFileContentAction,
} from '@/lib/file-content-view';

// S5b2-2d part 7c-3, #209 r1 (1) and (2): what the diff view shows of the whole files. The server sends a reason key per
// side; the face maps it through one label map with a neutral fallback, and each state has its own action: Retry where
// a new request may help, a refresh of the diff where only a fresh diff can, and nothing where neither can.

const ANSWER: IFileContentAnswer = {
  oldContent: 'old\n', newContent: 'new\n', truncated: false, binary: false, unavailable: { old: null, new: null },
};
const view = (answer: Partial<IFileContentAnswer>, oldRef = 'HEAD', newRef = 'WORKTREE') =>
  fileContentView({ kind: 'answer', answer: { ...ANSWER, ...answer } }, oldRef, newRef);
const newSide = (unavailable: IFileContentUnavailable) =>
  view({ oldContent: '', newContent: '', unavailable: { old: null, new: unavailable } });

describe('fileContentView: an answer', () => {
  it('both files read: both shown, no note, no action', () => {
    expect(view({})).toEqual({ content: { oldContent: 'old\n', newContent: 'new\n' }, note: null, action: null });
  });

  // Every state the server sends, with its key and its action (#209 r1 (2): pin the action for each state).
  it.each<[string, IFileContentUnavailable, string, TFileContentAction]>([
    ['over the limit, with its size', { reason: 'too-large', size: 1_000_001 }, 'fileReasonTooLarge', null],
    ['over the limit, no size', { reason: 'too-large' }, 'fileReasonTooLargeNoSize', null],
    ['over the limit, a size that is not a count', { reason: 'too-large', size: 1.5 }, 'fileReasonTooLargeNoSize', null],
    ['not a regular file', { reason: 'refused-not-file' }, 'fileReasonNotFile', null],
    ['a real path out of the root', { reason: 'refused-link-out' }, 'fileReasonLinkOut', null],
    ['outside the root', { reason: 'refused-outside' }, 'fileReasonOutside', null],
    ['a repo top too wide', { reason: 'refused-wide-repo' }, 'fileReasonWideRepo', null],
    ['not in the worktree now', { reason: 'gone' }, 'fileReasonGone', 'refresh'],
    ['not in the ref now', { reason: 'not-in-ref' }, 'fileReasonNotInRef', 'refresh'],
    ['changed while read', { reason: 'changed' }, 'fileReasonChanged', 'retry'],
    ['changed after the diff (later_diff_blob_ids): only a fresh diff helps', { reason: 'changed-since-diff' }, 'fileReasonChangedSinceDiff', 'refresh'],
    ['git cannot show it', { reason: 'git-failed' }, 'fileReasonGitFailed', null],
    ['agent side down', { reason: 'read-failed', code: 'ERUNNERDOWN' }, 'fileReasonRunner', 'retry'],
    ['no agent side', { reason: 'read-failed', code: 'ENOAGENTSIDE' }, 'fileReasonRunner', 'retry'],
    ['a timeout', { reason: 'read-failed', code: 'ETIMEDOUT' }, 'fileReasonTimeout', 'retry'],
    ['a mount that does not answer (the runner lanes)', { reason: 'read-failed', code: 'EFSHUNG' }, 'fileReasonTimeout', 'retry'],
    ['no lane slot (the runner lanes)', { reason: 'read-failed', code: 'EFSBUSY' }, 'fileReasonTimeout', 'retry'],
    ['no permission', { reason: 'read-failed', code: 'EACCES' }, 'fileReasonAccess', 'retry'],
    ['another code', { reason: 'read-failed', code: 'EIO' }, 'fileReasonUnknown', 'retry'],
    ['no code', { reason: 'read-failed' }, 'fileReasonUnknown', 'retry'],
    ['a code from the prototype', { reason: 'read-failed', code: 'constructor' }, 'fileReasonUnknown', 'retry'],
    ['a reason this client does not know', { reason: 'newer' as IFileContentUnavailable['reason'] }, 'fileReasonUnknown', 'retry'],
    ['a reason from the prototype', { reason: 'toString' as IFileContentUnavailable['reason'] }, 'fileReasonUnknown', 'retry'],
  ])('%s', (_name, unavailable, key, action) => {
    const shown = newSide(unavailable);
    expect(shown.content).toBeNull();
    expect(shown.note?.heading).toBe('fileNotShown');
    expect(shown.note?.lines).toEqual([{ side: 'worktree', key, values: expect.any(Object) }]);
    expect(shown.action).toBe(action);
  });

  it('a line carries its values: the ref, the limit, and the size only when it is a count', () => {
    expect(newSide({ reason: 'too-large', size: 1_000_001 }).note?.lines[0].values)
      .toEqual({ ref: 'WORKTREE', limit: FILE_CONTENT_MAX_BYTES, size: 1_000_001 });
    expect(newSide({ reason: 'too-large' }).note?.lines[0].values).toEqual({ ref: 'WORKTREE', limit: FILE_CONTENT_MAX_BYTES });
    expect(view({ unavailable: { old: { reason: 'not-in-ref' }, new: null } }, 'main').note?.lines)
      .toEqual([{ side: { ref: 'main' }, key: 'fileReasonNotInRef', values: { ref: 'main', limit: FILE_CONTENT_MAX_BYTES } }]);
  });

  it('two sides: a line each, in order; a refresh beats Retry, and Retry beats nothing', () => {
    const both = view({ unavailable: { old: { reason: 'not-in-ref' }, new: { reason: 'read-failed', code: 'EIO' } } }, 'main');
    expect(both.note?.lines.map((line) => [line.side, line.key])).toEqual([[{ ref: 'main' }, 'fileReasonNotInRef'], ['worktree', 'fileReasonUnknown']]);
    expect(both.action).toBe('refresh');
    expect(view({ unavailable: { old: { reason: 'git-failed' }, new: { reason: 'changed' } } }).action).toBe('retry');
    expect(view({ unavailable: { old: { reason: 'git-failed' }, new: { reason: 'too-large' } } }).action).toBeNull();
  });

  it('a server from before 7c-3 (no `unavailable`): over the limit and binary are named, with no action', () => {
    const { unavailable: _unused, ...older } = ANSWER;
    expect(fileContentView({ kind: 'answer', answer: { ...older, truncated: true } }, 'HEAD', 'WORKTREE')).toEqual({
      content: null,
      note: { heading: 'fileNotShown', lines: [{ side: null, key: 'fileReasonTooLargeNoSize', values: { limit: FILE_CONTENT_MAX_BYTES } }] },
      action: null,
    });
    expect(view({ binary: true })).toEqual({
      content: null, note: { heading: 'fileNotShown', lines: [{ side: null, key: 'fileReasonBinary', values: {} }] }, action: null,
    });
  });
});

describe('fileContentView: a request that failed', () => {
  it.each<[string, number, string | null, string, TFileContentAction]>([
    ['a bad request', 400, 'bad-request', 'fileLoadBadRequest', null],
    ['the session is gone', 404, 'session-not-found', 'fileLoadSessionGone', null],
    ['no cwd', 500, 'no-cwd', 'fileLoadNoCwd', 'retry'],
    ['the route failed', 500, 'failed', 'fileLoadFailed', 'retry'],
    ['a 4xx with no code', 403, null, 'fileLoadStatus', null],
    ['a 5xx with no code', 502, null, 'fileLoadStatus', 'retry'],
    ['a code this client does not know, 4xx', 409, 'newer', 'fileLoadStatus', null],
    ['a code from the prototype', 400, 'hasOwnProperty', 'fileLoadStatus', null],
  ])('%s', (_name, status, code, key, action) => {
    expect(fileContentView({ kind: 'http', status, code }, 'HEAD', 'WORKTREE')).toEqual({
      content: null, note: { heading: 'fileNotLoaded', lines: [{ side: null, key, values: { status } }] }, action,
    });
  });

  it('the network failed: its own line, and Retry', () => {
    expect(fileContentView({ kind: 'network' }, 'HEAD', 'WORKTREE')).toEqual({
      content: null, note: { heading: 'fileNotLoaded', lines: [{ side: null, key: 'fileLoadNetwork', values: {} }] }, action: 'retry',
    });
  });
});

describe('errorCodeOf', () => {
  it('reads only a string code of an object body', () => {
    expect(errorCodeOf({ error: 'x', code: 'no-cwd' })).toBe('no-cwd');
    expect(errorCodeOf({ error: 'x' })).toBeNull();
    expect(errorCodeOf({ code: 4 })).toBeNull();
    expect(errorCodeOf(null)).toBeNull();
    expect(errorCodeOf('no-cwd')).toBeNull();
    expect(errorCodeOf(Object.create({ code: 'inherited' }))).toBeNull();
  });
});

describe('the words: every key the view gives is in messages/*/diff.json, in every locale', () => {
  const KEYS = [
    'fileNotShown', 'fileNotLoaded', 'fileSideWorktree', 'fileRetry', 'fileRefreshDiff',
    'fileReasonTooLarge', 'fileReasonTooLargeNoSize', 'fileReasonNotFile', 'fileReasonLinkOut', 'fileReasonOutside',
    'fileReasonWideRepo', 'fileReasonGone', 'fileReasonNotInRef', 'fileReasonChanged', 'fileReasonChangedSinceDiff', 'fileReasonGitFailed',
    'fileReasonRunner', 'fileReasonTimeout', 'fileReasonAccess', 'fileReasonUnknown', 'fileReasonBinary',
    'fileLoadBadRequest', 'fileLoadSessionGone', 'fileLoadNoCwd', 'fileLoadFailed', 'fileLoadStatus', 'fileLoadNetwork',
  ];
  const dir = path.join(process.cwd(), 'messages');
  const locales = fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'diff.json')));

  it('11 locales', () => {
    expect(locales).toHaveLength(11);
  });

  it.each(locales)('%s: each key has words, and each placeholder the view fills', (locale) => {
    const words = JSON.parse(fs.readFileSync(path.join(dir, locale, 'diff.json'), 'utf-8')) as Record<string, string>;
    for (const key of KEYS) expect(typeof words[key] === 'string' && words[key].length > 0, `${locale} ${key}`).toBe(true);
    expect(words.fileReasonTooLarge).toMatch(/\{size, number\}/);
    expect(words.fileReasonTooLarge).toMatch(/\{limit, number\}/);
    expect(words.fileReasonTooLargeNoSize).toMatch(/\{limit, number\}/);
    expect(words.fileReasonNotInRef).toMatch(/\{ref\}/);
    expect(words.fileLoadStatus).toMatch(/\{status\}/);
  });

  it('the view gives no key outside that list', () => {
    const states: IFileContentUnavailable[] = [
      'too-large', 'refused-not-file', 'refused-link-out', 'refused-outside', 'refused-wide-repo', 'gone', 'not-in-ref',
      'changed', 'git-failed', 'read-failed',
    ].map((reason) => ({ reason }) as IFileContentUnavailable);
    const keys = states.map((state) => newSide(state).note?.lines[0].key);
    keys.push(newSide({ reason: 'too-large', size: 3 }).note?.lines[0].key);
    for (const code of ['ERUNNERDOWN', 'ETIMEDOUT', 'EACCES']) keys.push(newSide({ reason: 'read-failed', code }).note?.lines[0].key);
    for (const key of keys) expect(KEYS).toContain(key);
  });
});

describe('fileContentQuery: the request for one file of the diff (later_diff_blob_ids)', () => {
  const FILE: IGitDiffFile = {
    oldName: 'a.txt', newName: 'a.txt', oldHeaderLine: '', newHeaderLine: '', hunks: ['@@ -1 +1 @@'], additions: 1, deletions: 1,
    isBinary: false, isNew: false, isDeleted: false, isRenamed: false, oldBlob: '1'.repeat(40), newBlob: '2'.repeat(40),
  };
  const query = (file: Partial<IGitDiffFile>) => Object.fromEntries(fileContentQuery({ ...FILE, ...file }, 's', 'HEAD', 'WORKTREE') ?? []);

  it('both paths and both ids the diff named', () => {
    expect(query({})).toEqual({
      session: 's', oldRef: 'HEAD', newRef: 'WORKTREE', oldPath: 'a.txt', newPath: 'a.txt', oldBlob: '1'.repeat(40), newBlob: '2'.repeat(40),
    });
  });

  it('a diff with no ids: the paths alone, as before', () => {
    expect(query({ oldBlob: null, newBlob: null })).toEqual({ session: 's', oldRef: 'HEAD', newRef: 'WORKTREE', oldPath: 'a.txt', newPath: 'a.txt' });
  });

  it('an added file: no old path and no old id; a deleted file: no new path and no new id', () => {
    expect(query({ oldName: '/dev/null', isNew: true, oldBlob: null })).toEqual({
      session: 's', oldRef: 'HEAD', newRef: 'WORKTREE', newPath: 'a.txt', newBlob: '2'.repeat(40),
    });
    expect(query({ newName: '/dev/null', isDeleted: true, newBlob: null })).toEqual({
      session: 's', oldRef: 'HEAD', newRef: 'WORKTREE', oldPath: 'a.txt', oldBlob: '1'.repeat(40),
    });
  });

  it('an id with no path beside it is not sent', () => {
    expect(query({ oldName: '/dev/null', isNew: true })).not.toHaveProperty('oldBlob');
  });

  it('no path on either side: no request', () => {
    expect(fileContentQuery({ ...FILE, oldName: '/dev/null', newName: '/dev/null' }, 's', 'HEAD', 'WORKTREE')).toBeNull();
  });
});

// #222 r1 (3): a card is one file of one diff, its ids included: a new diff with new ids is a new card, which reads its
// files once; a diff that reads the same keeps the card and its answer.
describe('fileCardKey: the identity of one file card', () => {
  const FILE: IGitDiffFile = {
    oldName: 'a.txt', newName: 'a.txt', oldHeaderLine: '', newHeaderLine: '', hunks: ['@@ -1 +1 @@'], additions: 1, deletions: 1,
    isBinary: false, isNew: false, isDeleted: false, isRenamed: false, oldBlob: '1'.repeat(40), newBlob: '2'.repeat(40),
  };
  const key = (file: Partial<IGitDiffFile>) => fileCardKey('a.txt#0', { ...FILE, ...file });

  it('the same file of the same diff: the same key', () => {
    expect(key({})).toBe(key({}));
  });

  it.each<[string, Partial<IGitDiffFile>]>([
    ['a new worktree id (an edit that keeps the counts)', { newBlob: '3'.repeat(40) }],
    ['a new old id (a commit that keeps the counts)', { oldBlob: '3'.repeat(40) }],
    ['ids where there were none', { oldBlob: null, newBlob: null }],
    ['other counts', { additions: 2 }],
    ['another hunk count', { hunks: ['@@ -1 +1 @@', '@@ -5 +5 @@'] }],
  ])('%s: another key', (_name, change) => {
    expect(key(change)).not.toBe(key({}));
  });

  it('the list key is part of it', () => {
    expect(fileCardKey('b.txt#1', FILE)).not.toBe(fileCardKey('a.txt#0', FILE));
  });

  // #222 r2 (3): an explicit Refresh makes new cards, even when the new diff reads the same.
  it('the refresh token is part of it; no token is token 0', () => {
    expect(fileCardKey('a.txt#0', FILE, 1)).not.toBe(fileCardKey('a.txt#0', FILE, 0));
    expect(fileCardKey('a.txt#0', FILE, 1)).toBe(fileCardKey('a.txt#0', FILE, 1));
    expect(fileCardKey('a.txt#0', FILE)).toBe(fileCardKey('a.txt#0', FILE, 0));
  });
});
