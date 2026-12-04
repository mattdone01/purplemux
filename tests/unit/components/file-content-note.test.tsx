import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { FileContentNote } from '@/components/features/workspace/diff-file-list';
import { fileContentView, type TFileContentOutcome } from '@/lib/file-content-view';
import en from '../../../messages/en/diff.json';
import ja from '../../../messages/ja/diff.json';

// #209 r1 (1) and (2): the note above a file's hunks shows the face's words for the served reason (never a code, a
// sentence from the server or git's words) and the one action that can help: Retry, Refresh diff, or none.

const render = (outcome: TFileContentOutcome, options: { refresh?: boolean; locale?: 'en' | 'ja'; oldRef?: string } = {}) => {
  const shown = fileContentView(outcome, options.oldRef ?? 'HEAD', 'WORKTREE');
  if (!shown.note) throw new Error('no note');
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={options.locale ?? 'en'} timeZone="UTC" messages={{ diff: options.locale === 'ja' ? ja : en }}>
      <FileContentNote note={shown.note} action={shown.action} onRetry={() => {}} onRefreshDiff={options.refresh === false ? undefined : () => {}} />
    </NextIntlClientProvider>,
  );
};
const answer = (old: unknown, next: unknown): TFileContentOutcome => ({
  kind: 'answer',
  answer: { oldContent: '', newContent: '', truncated: false, binary: false, unavailable: { old, new: next } as never },
});
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

describe('FileContentNote', () => {
  it('a file over the limit: its size and the limit as numbers, and no action', () => {
    const html = render(answer(null, { reason: 'too-large', size: 1_000_001 }));
    expect(text(html)).toBe('Whole file not shown; the changes below come from the diff. working tree: 1,000,001 bytes, over the 1,000,000-byte limit.');
    expect(html).not.toContain('file-content-action');
  });

  it('a read failure: the face\'s words for its code, and Retry', () => {
    const html = render(answer(null, { reason: 'read-failed', code: 'EACCES' }));
    expect(text(html)).toContain('working tree: No permission to read it.');
    expect(text(html)).not.toContain('EACCES');
    expect(text(html)).toMatch(/Retry$/);
  });

  it('not in the ref now: the ref\'s name, and Refresh diff where the view can read the diff again', () => {
    const outcome = answer({ reason: 'not-in-ref' }, null);
    expect(text(render(outcome, { oldRef: 'main' }))).toBe(
      'Whole file not shown; the changes below come from the diff. main: Not in main now: the history changed after the diff was read. Refresh diff',
    );
    // The history view gives no refresh: no button, since Retry cannot help.
    expect(render(outcome, { oldRef: 'main', refresh: false })).not.toContain('file-content-action');
  });

  it('two sides: a line each', () => {
    const html = render(answer({ reason: 'git-failed' }, { reason: 'refused-wide-repo' }));
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(text(html)).toContain('HEAD: Git cannot show this version.');
    expect(text(html)).toContain('working tree: The repository\'s top folder is the home folder or /');
  });

  it('a reason this client does not know: neutral words, never the token', () => {
    const html = render(answer(null, { reason: 'some-new-reason' }));
    expect(text(html)).toContain('working tree: It could not be read.');
    expect(html).not.toContain('some-new-reason');
  });

  it('a failed request: the body\'s code decides the words and the action', () => {
    expect(text(render({ kind: 'http', status: 404, code: 'session-not-found' })))
      .toBe('Whole file not loaded; the changes below come from the diff. The session is gone.');
    expect(text(render({ kind: 'http', status: 503, code: null }))).toBe(
      'Whole file not loaded; the changes below come from the diff. The server answered 503. Retry',
    );
  });

  it('changed after the diff (later_diff_blob_ids): the label map\'s words in another locale, Refresh diff, never the token', () => {
    const html = render(answer(null, { reason: 'changed-since-diff' }), { locale: 'ja' });
    expect(text(html)).toContain(ja.fileReasonChangedSinceDiff);
    expect(text(html)).toContain(ja.fileRefreshDiff);
    expect(text(html)).not.toContain(ja.fileRetry);
    expect(html).not.toContain('changed-since-diff');
    expect(text(render(answer(null, { reason: 'changed-since-diff' })))).toBe(
      'Whole file not shown; the changes below come from the diff. working tree: The file changed after the diff was read. Refresh diff',
    );
  });

  it('another locale gives its own words', () => {
    const html = render(answer(null, { reason: 'gone' }), { locale: 'ja' });
    expect(text(html)).toContain(ja.fileReasonGone);
    expect(text(html)).toContain(ja.fileRefreshDiff);
  });
});
