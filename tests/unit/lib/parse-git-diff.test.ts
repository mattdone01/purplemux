import { describe, expect, it } from 'vitest';
import { blobIdOf } from '@/lib/git-blob-id';
import { parseMultiFileDiff } from '@/lib/parse-git-diff';

// later_diff_blob_ids: the diff names the blob of each side on its index line (`--full-index`). The file view reads the
// old side by that id and compares the worktree with the new one, so the whole files match the hunks. Only a full id is
// an id; an abbreviated one, the all-zero id (a side that does not exist) and a missing line give null.

const SHA1_OLD = '422c2b7ab3b3c668038da977e4e93a5fc623169c';
const SHA1_NEW = '0f7bc766052a5a0ee28a393d51d2370f96d8ceb8';
const SHA256_OLD = 'a'.repeat(64);
const SHA256_NEW = '0123456789abcdef'.repeat(4);
const ZERO = '0'.repeat(40);

const diffWith = (indexLine: string | null, names = ['a/a.txt', 'b/a.txt']) => [
  'diff --git a/a.txt b/a.txt',
  ...(indexLine === null ? [] : [indexLine]),
  `--- ${names[0]}`,
  `+++ ${names[1]}`,
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '',
].join('\n');

const one = (indexLine: string | null, names?: string[]) => {
  const files = parseMultiFileDiff(diffWith(indexLine, names));
  expect(files).toHaveLength(1);
  return { oldBlob: files[0].oldBlob, newBlob: files[0].newBlob };
};

describe('parseMultiFileDiff: the blob ids of the index line', () => {
  it('full SHA-1 ids, with a mode', () => {
    expect(one(`index ${SHA1_OLD}..${SHA1_NEW} 100644`)).toEqual({ oldBlob: SHA1_OLD, newBlob: SHA1_NEW });
  });

  it('full SHA-256 ids, with no mode (a mode change keeps the mode on its own lines)', () => {
    expect(one(`index ${SHA256_OLD}..${SHA256_NEW}`)).toEqual({ oldBlob: SHA256_OLD, newBlob: SHA256_NEW });
  });

  it('an added file: the all-zero old id is no id; the new id is read', () => {
    expect(one(`index ${ZERO}..${SHA1_NEW}`, ['/dev/null', 'b/a.txt'])).toEqual({ oldBlob: null, newBlob: SHA1_NEW });
  });

  it('a deleted file: the all-zero new id is no id', () => {
    expect(one(`index ${SHA1_OLD}..${ZERO} 100644`, ['a/a.txt', '/dev/null'])).toEqual({ oldBlob: SHA1_OLD, newBlob: null });
  });

  it.each([
    ['abbreviated ids (a diff without --full-index)', 'index 422c2b7..0f7bc76 100644'],
    ['upper case', `index ${SHA1_OLD.toUpperCase()}..${SHA1_NEW} 100644`],
    ['two lengths', `index ${SHA1_OLD}..${SHA256_NEW}`],
    ['41 hex', `index ${SHA1_OLD}0..${SHA1_NEW}0`],
    ['not hex', `index ${'g'.repeat(40)}..${SHA1_NEW}`],
    ['three ids (a combined diff)', `index ${SHA1_OLD},${SHA1_OLD}..${SHA1_NEW}`],
    ['words after the mode', `index ${SHA1_OLD}..${SHA1_NEW} 100644 x`],
  ])('%s: no ids', (_name, line) => {
    expect(one(line)).toEqual({ oldBlob: null, newBlob: null });
  });

  // #222 r1 (5): a submodule's ids are commits of another repo, never blobs of this one.
  it.each([
    ['a changed submodule', [`index ${SHA1_OLD}..${SHA1_NEW} 160000`]],
    ['an added submodule', ['new file mode 160000', `index ${ZERO}..${SHA1_NEW}`]],
    ['a deleted submodule', ['deleted file mode 160000', `index ${SHA1_OLD}..${ZERO}`]],
    ['a file that became a submodule', ['old mode 100644', 'new mode 160000', `index ${SHA1_OLD}..${SHA1_NEW}`]],
  ])('%s: no ids', (_name, header) => {
    const diff = ['diff --git a/m b/m', ...header, '--- a/m', '+++ b/m', '@@ -1 +1 @@', '-Subproject commit 1', '+Subproject commit 2', ''].join('\n');
    const [file] = parseMultiFileDiff(diff);
    expect([file.oldBlob, file.newBlob]).toEqual([null, null]);
  });

  // #222 r2 (1): the submodule rule is the submodule's own; the next file keeps its ids.
  it('a submodule entry followed by a regular file: the file keeps its ids', () => {
    const diff = [
      'diff --git a/m b/m', `index ${SHA1_OLD}..${SHA1_NEW} 160000`, '--- a/m', '+++ b/m', '@@ -1 +1 @@', '-Subproject commit 1', '+Subproject commit 2',
      'diff --git a/a.txt b/a.txt', `index ${SHA1_OLD}..${SHA1_NEW} 100644`, '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new', '',
    ].join('\n');
    const files = parseMultiFileDiff(diff);
    expect(files.map((file) => [file.newName, file.oldBlob, file.newBlob])).toEqual([['m', null, null], ['a.txt', SHA1_OLD, SHA1_NEW]]);
  });

  it('a submodule added by mode lines, then a regular file with no mode: the file keeps its ids', () => {
    const diff = [
      'diff --git a/m b/m', 'new file mode 160000', `index ${'0'.repeat(40)}..${SHA1_NEW}`, '--- /dev/null', '+++ b/m', '@@ -0,0 +1 @@', '+Subproject commit 2',
      'diff --git a/a.txt b/a.txt', `index ${SHA1_OLD}..${SHA1_NEW}`, '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new', '',
    ].join('\n');
    const files = parseMultiFileDiff(diff);
    expect(files.map((file) => [file.oldBlob, file.newBlob])).toEqual([[null, null], [SHA1_OLD, SHA1_NEW]]);
  });

  it('no index line: no ids', () => {
    expect(one(null)).toEqual({ oldBlob: null, newBlob: null });
  });

  it('a line in a hunk that looks like an index line is the hunk\'s, never the ids', () => {
    const diff = [
      'diff --git a/a.txt b/a.txt',
      `index ${SHA1_OLD}..${SHA1_NEW} 100644`,
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1 @@',
      `-index ${'1'.repeat(40)}..${'2'.repeat(40)}`,
      `+index ${'3'.repeat(40)}..${'4'.repeat(40)}`,
      '',
    ].join('\n');
    const [file] = parseMultiFileDiff(diff);
    expect([file.oldBlob, file.newBlob]).toEqual([SHA1_OLD, SHA1_NEW]);
  });

  it('each file keeps its own ids', () => {
    const files = parseMultiFileDiff(diffWith(`index ${SHA1_OLD}..${SHA1_NEW} 100644`) + diffWith('index 1111111..2222222 100644'));
    expect(files.map((file) => [file.oldBlob, file.newBlob])).toEqual([[SHA1_OLD, SHA1_NEW], [null, null]]);
  });
});

describe('blobIdOf', () => {
  it('a full id of either length, never the all-zero id of either length', () => {
    expect(blobIdOf(SHA1_OLD)).toBe(SHA1_OLD);
    expect(blobIdOf(SHA256_OLD)).toBe(SHA256_OLD);
    expect(blobIdOf(ZERO)).toBeNull();
    expect(blobIdOf('0'.repeat(64))).toBeNull();
    expect(blobIdOf('422c2b7')).toBeNull();
    expect(blobIdOf('')).toBeNull();
  });
});
