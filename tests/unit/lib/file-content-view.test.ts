import { describe, expect, it } from 'vitest';
import { fileContentView, sideName, type IFileContentAnswer } from '@/lib/file-content-view';

// S5b2-2d part 7c-3: what the diff view shows of the whole files. Every state has its own face; a side that was not
// read is never shown as an empty file.

const ANSWER: IFileContentAnswer = {
  oldContent: 'old\n', newContent: 'new\n', truncated: false, binary: false, unavailable: { old: null, new: null },
};
const view = (answer: Partial<IFileContentAnswer>, oldRef = 'HEAD', newRef = 'WORKTREE') =>
  fileContentView({ kind: 'answer', answer: { ...ANSWER, ...answer } }, oldRef, newRef);

describe('fileContentView', () => {
  it('both files read: both shown, no note', () => {
    expect(view({})).toEqual({ content: { oldContent: 'old\n', newContent: 'new\n' }, note: null, retry: false });
  });

  it('a side that was not read: no content, the reason with the side\'s name, and Retry', () => {
    expect(view({ oldContent: '', newContent: '', unavailable: { old: null, new: 'cannot be read (EACCES)' } })).toEqual({
      content: null, note: 'Whole file not shown. worktree: cannot be read (EACCES).', retry: true,
    });
    expect(view({ unavailable: { old: 'not in main now: the history changed after the diff was read', new: 'refused: not a regular file' } }, 'main', 'WORKTREE'))
      .toMatchObject({ content: null, note: 'Whole file not shown. main: not in main now: the history changed after the diff was read; worktree: refused: not a regular file.' });
  });

  it('over the limit: no content, its reason when the server gives one, else a sentence', () => {
    expect(view({ truncated: true, unavailable: { old: null, new: '1000001 bytes, over the 1000000-byte limit' } }).note)
      .toBe('Whole file not shown. worktree: 1000001 bytes, over the 1000000-byte limit.');
    // A server from before 7c-3 sends no `unavailable`.
    const { unavailable: _unused, ...older } = ANSWER;
    expect(fileContentView({ kind: 'answer', answer: { ...older, truncated: true } }, 'HEAD', 'WORKTREE'))
      .toEqual({ content: null, note: 'Whole file not shown: over the size limit.', retry: false });
  });

  it('binary data: no content, a sentence, no Retry', () => {
    expect(view({ binary: true })).toEqual({ content: null, note: 'Whole file not shown: it holds binary data.', retry: false });
  });

  it('a request that failed: a sentence with the status, or the network failure, and Retry', () => {
    expect(fileContentView({ kind: 'http', status: 500 }, 'HEAD', 'WORKTREE'))
      .toEqual({ content: null, note: 'Whole file not loaded (HTTP 500).', retry: true });
    expect(fileContentView({ kind: 'network' }, 'HEAD', 'WORKTREE'))
      .toEqual({ content: null, note: 'Whole file not loaded: the request failed.', retry: true });
  });

  it('names the worktree in words and a ref as given', () => {
    expect([sideName('WORKTREE'), sideName('HEAD'), sideName('abc1234')]).toEqual(['worktree', 'HEAD', 'abc1234']);
  });
});
