// What the diff view shows of the whole files behind a diff (layout/file-content, S5b2-2d part 7c-3). This module owns
// the vocabulary on both sides: the reason keys the server sends per side, and the label keys (messages/*/diff.json) the
// face shows. A side the server could not read gives its reason, never an empty file; a request that failed gives a
// sentence. Each reason says whether a new request can help (Retry), whether only a fresh diff can (Refresh), or
// neither. The hunks show in every case: they come from the diff itself. It has no runtime import but
// timeline-read-failure, which runs on both sides too.

import type { IGitDiffFile } from '@/lib/parse-git-diff';
import { readFailureReason, type TReadFailureReason } from '@/lib/timeline-read-failure';

/** The most bytes of one whole file the view shows; a larger file is a failure with its size, never a cut text. */
export const FILE_CONTENT_MAX_BYTES = 1_000_000;

/**
 * Why one side's whole file is not shown, as the server sends it (never a sentence, never git's own words):
 * - `too-large`: over FILE_CONTENT_MAX_BYTES; `size` when it is known.
 * - `refused-not-file`, `refused-link-out`, `refused-outside`: the read rule refused it. `refused-link-out` is a real
 *   path outside the root or in a denied folder (the rule names both alike), or a link whose folder is outside the root.
 * - `refused-wide-repo`: the repo's top is the agents' home or /, so the root stays the session's folder, and the file is
 *   outside it.
 * - `gone`: not in the worktree now; `not-in-ref`: not in the ref now. The diff is older than the files.
 * - `changed`: the file changed while it was read.
 * - `changed-since-diff`: the worktree file is not the blob the diff named (later_diff_blob_ids): it changed after the
 *   diff was read, so its text would not match the hunks.
 * - `git-failed`: git answered that it cannot show this version (an exit code, not a missing path).
 * - `read-failed`: the read or the command did not complete; `code` is its failure code (readFailureReason maps it).
 */
export type TFileContentReason =
  | 'too-large' | 'refused-not-file' | 'refused-link-out' | 'refused-outside' | 'refused-wide-repo' | 'gone' | 'not-in-ref' | 'changed'
  | 'changed-since-diff' | 'git-failed' | 'read-failed';

export interface IFileContentUnavailable {
  reason: TFileContentReason;
  size?: number;
  code?: string;
}

/** The answer of GET /api/layout/file-content. `unavailable` names, per side, why its whole file is not shown. */
export interface IFileContentAnswer {
  oldContent: string;
  newContent: string;
  truncated: boolean;
  binary: boolean;
  unavailable?: { old: IFileContentUnavailable | null; new: IFileContentUnavailable | null };
}

/** The `code` of a refused or failed request's body, beside its `error` text. */
export type TFileContentErrorCode = 'bad-request' | 'session-not-found' | 'no-cwd' | 'failed';

export type TFileContentOutcome =
  | { kind: 'answer'; answer: IFileContentAnswer }
  | { kind: 'http'; status: number; code: string | null }
  | { kind: 'network' };

/** What a new request can do: read again (retry), nothing until the diff is read again (refresh), or nothing. */
export type TFileContentAction = 'retry' | 'refresh' | null;

/** The side a line is about: the worktree (a label), a ref as the diff names it, or null for the whole request. */
export type TFileContentSide = 'worktree' | { ref: string } | null;

/** One line of the note: a diff.json key and its values, for one side or for the request. */
export interface IFileContentNoteLine {
  side: TFileContentSide;
  key: string;
  values: Record<string, string | number>;
}

export interface IFileContentView {
  /** Both whole files, or null: the view never shows one side whole and the other empty. */
  content: { oldContent: string; newContent: string } | null;
  /** Why no whole file is shown: the heading key, and one line per side or one for the request. Null when shown. */
  note: { heading: 'fileNotShown' | 'fileNotLoaded'; lines: IFileContentNoteLine[] } | null;
  action: TFileContentAction;
}

/** The diff.json key of each read failure reason. */
const READ_FAILURE_KEYS: Readonly<Record<TReadFailureReason, string>> = {
  runner: 'fileReasonRunner',
  timeout: 'fileReasonTimeout',
  access: 'fileReasonAccess',
  unknown: 'fileReasonUnknown',
};

/** Each reason's label key and action. Read failures and a changed file may read well next time; the rest cannot. */
const REASONS: Readonly<Record<Exclude<TFileContentReason, 'read-failed'>, { key: string; action: TFileContentAction }>> = {
  'too-large': { key: 'fileReasonTooLarge', action: null },
  'refused-not-file': { key: 'fileReasonNotFile', action: null },
  'refused-link-out': { key: 'fileReasonLinkOut', action: null },
  'refused-outside': { key: 'fileReasonOutside', action: null },
  'refused-wide-repo': { key: 'fileReasonWideRepo', action: null },
  gone: { key: 'fileReasonGone', action: 'refresh' },
  'not-in-ref': { key: 'fileReasonNotInRef', action: 'refresh' },
  changed: { key: 'fileReasonChanged', action: 'retry' },
  'changed-since-diff': { key: 'fileReasonChangedSinceDiff', action: 'refresh' },
  'git-failed': { key: 'fileReasonGitFailed', action: null },
};

/** The neutral words for a reason this client does not know (a newer server): it may read well next time. */
const UNKNOWN_REASON = { key: 'fileReasonUnknown', action: 'retry' as TFileContentAction };

const sideOf = (ref: string): TFileContentSide => (ref === 'WORKTREE' ? 'worktree' : { ref });

const lineOf = (unavailable: IFileContentUnavailable, ref: string): { line: IFileContentNoteLine; action: TFileContentAction } => {
  const values: Record<string, string | number> = { ref, limit: FILE_CONTENT_MAX_BYTES };
  if (unavailable.reason === 'read-failed') {
    return { line: { side: sideOf(ref), key: READ_FAILURE_KEYS[readFailureReason(unavailable.code)], values }, action: 'retry' };
  }
  const known = typeof unavailable.reason === 'string' && Object.hasOwn(REASONS, unavailable.reason)
    ? REASONS[unavailable.reason as keyof typeof REASONS] : UNKNOWN_REASON;
  if (unavailable.reason === 'too-large') {
    const sized = typeof unavailable.size === 'number' && Number.isSafeInteger(unavailable.size);
    if (sized) values.size = unavailable.size as number;
    return { line: { side: sideOf(ref), key: sized ? 'fileReasonTooLarge' : 'fileReasonTooLargeNoSize', values }, action: null };
  }
  return { line: { side: sideOf(ref), key: known.key, values }, action: known.action };
};

/** The strongest action of the lines: a refresh shows when any side needs a fresh diff, else Retry when any side may help. */
const actionOf = (actions: TFileContentAction[]): TFileContentAction =>
  (actions.includes('refresh') ? 'refresh' : actions.includes('retry') ? 'retry' : null);

/** The diff.json key of a refused or failed request, by the body's code, then by the status. */
const REQUEST_KEYS: Readonly<Record<TFileContentErrorCode, { key: string; action: TFileContentAction }>> = {
  'bad-request': { key: 'fileLoadBadRequest', action: null },
  'session-not-found': { key: 'fileLoadSessionGone', action: null },
  'no-cwd': { key: 'fileLoadNoCwd', action: 'retry' },
  failed: { key: 'fileLoadFailed', action: 'retry' },
};

const requestLine = (status: number, code: string | null): { line: IFileContentNoteLine; action: TFileContentAction } => {
  if (code !== null && Object.hasOwn(REQUEST_KEYS, code)) {
    const { key, action } = REQUEST_KEYS[code as TFileContentErrorCode];
    return { line: { side: null, key, values: { status } }, action };
  }
  // No known code: the status decides. A 5xx may answer next time; a 4xx will not.
  return { line: { side: null, key: 'fileLoadStatus', values: { status } }, action: status >= 500 ? 'retry' : null };
};

export const fileContentView = (outcome: TFileContentOutcome, oldRef: string, newRef: string): IFileContentView => {
  if (outcome.kind === 'network') {
    return { content: null, note: { heading: 'fileNotLoaded', lines: [{ side: null, key: 'fileLoadNetwork', values: {} }] }, action: 'retry' };
  }
  if (outcome.kind === 'http') {
    const { line, action } = requestLine(outcome.status, outcome.code);
    return { content: null, note: { heading: 'fileNotLoaded', lines: [line] }, action };
  }
  const { answer } = outcome;
  const sides = [
    answer.unavailable?.old ? lineOf(answer.unavailable.old, oldRef) : null,
    answer.unavailable?.new ? lineOf(answer.unavailable.new, newRef) : null,
  ].filter((side): side is { line: IFileContentNoteLine; action: TFileContentAction } => side !== null);
  if (sides.length > 0) {
    return { content: null, note: { heading: 'fileNotShown', lines: sides.map((side) => side.line) }, action: actionOf(sides.map((side) => side.action)) };
  }
  if (answer.truncated) {
    return { content: null, note: { heading: 'fileNotShown', lines: [{ side: null, key: 'fileReasonTooLargeNoSize', values: { limit: FILE_CONTENT_MAX_BYTES } }] }, action: null };
  }
  if (answer.binary) return { content: null, note: { heading: 'fileNotShown', lines: [{ side: null, key: 'fileReasonBinary', values: {} }] }, action: null };
  return { content: { oldContent: answer.oldContent, newContent: answer.newContent }, note: null, action: null };
};

/**
 * The query of GET /api/layout/file-content for one file of the diff: each side's path, and beside it the blob id the diff
 * named for that side (later_diff_blob_ids), so the server reads the blob the hunks were made from. A side with no path
 * (an added or a deleted file) sends neither. Null when neither side has a path.
 */
export const fileContentQuery = (
  file: Pick<IGitDiffFile, 'oldName' | 'newName' | 'isNew' | 'isDeleted' | 'oldBlob' | 'newBlob'>,
  session: string,
  oldRef: string,
  newRef: string,
): URLSearchParams | null => {
  const oldPath = file.isNew || file.oldName === '/dev/null' ? '' : file.oldName;
  const newPath = file.isDeleted || file.newName === '/dev/null' ? '' : file.newName;
  if (!oldPath && !newPath) return null;
  const params = new URLSearchParams({ session, oldRef, newRef });
  if (oldPath) params.set('oldPath', oldPath);
  if (newPath) params.set('newPath', newPath);
  if (oldPath && file.oldBlob) params.set('oldBlob', file.oldBlob);
  if (newPath && file.newBlob) params.set('newBlob', file.newBlob);
  return params;
};

/**
 * The identity of one file card (#222 r1 (3)): the list's key, the hunk and line counts, and the blob ids the diff named. A
 * new diff that changes any of them is a new card, which reads its whole files once; a diff that reads the same keeps the
 * card and its answer. An edit or a commit that keeps the counts changes an id, so the card never keeps an answer about
 * blobs the diff no longer names. `refreshToken` (#222 r2 (3)) is the panel's count of explicit refreshes: a Refresh makes
 * new cards that read their files again, even when the new diff reads the same.
 */
export const fileCardKey = (
  listKey: string,
  file: Pick<IGitDiffFile, 'hunks' | 'additions' | 'deletions' | 'oldBlob' | 'newBlob'>,
  refreshToken = 0,
): string =>
  `${listKey}@${file.hunks.length}:${file.additions}:${file.deletions}@${file.oldBlob ?? '-'}..${file.newBlob ?? '-'}#${refreshToken}`;

/** The `code` of a refused or failed request's body, or null (a body that does not parse, or one with no code). */
export const errorCodeOf = (body: unknown): string | null =>
  typeof body === 'object' && body !== null && Object.hasOwn(body, 'code') && typeof (body as { code: unknown }).code === 'string'
    ? (body as { code: string }).code : null;
