// What the diff view shows of the whole files behind a diff (layout/file-content, S5b2-2d part 7c-3). A side the server
// could not read gives its reason, never an empty file; a request that failed gives a sentence and Retry. The hunks
// show in every case: they come from the diff itself.

/** The answer of GET /api/layout/file-content. `unavailable` names, per side, why its whole file is not shown. */
export interface IFileContentAnswer {
  oldContent: string;
  newContent: string;
  truncated: boolean;
  binary: boolean;
  unavailable?: { old: string | null; new: string | null };
}

export type TFileContentOutcome =
  | { kind: 'answer'; answer: IFileContentAnswer }
  | { kind: 'http'; status: number }
  | { kind: 'network' };

export interface IFileContentView {
  /** Both whole files, or null: the view never shows one side whole and the other empty. */
  content: { oldContent: string; newContent: string } | null;
  /** The sentence in place of the whole files, or null. */
  note: string | null;
  /** Whether a new request can change the answer. */
  retry: boolean;
}

/** The side's name for the reader: the worktree, or the ref the diff names. */
export const sideName = (ref: string): string => (ref === 'WORKTREE' ? 'worktree' : ref);

export const fileContentView = (outcome: TFileContentOutcome, oldRef: string, newRef: string): IFileContentView => {
  if (outcome.kind === 'network') return { content: null, note: 'Whole file not loaded: the request failed.', retry: true };
  if (outcome.kind === 'http') return { content: null, note: `Whole file not loaded (HTTP ${outcome.status}).`, retry: true };
  const { answer } = outcome;
  const reasons = [
    answer.unavailable?.old ? `${sideName(oldRef)}: ${answer.unavailable.old}` : null,
    answer.unavailable?.new ? `${sideName(newRef)}: ${answer.unavailable.new}` : null,
  ].filter((reason): reason is string => reason !== null);
  if (reasons.length > 0) return { content: null, note: `Whole file not shown. ${reasons.join('; ')}.`, retry: true };
  if (answer.truncated) return { content: null, note: 'Whole file not shown: over the size limit.', retry: false };
  if (answer.binary) return { content: null, note: 'Whole file not shown: it holds binary data.', retry: false };
  return { content: { oldContent: answer.oldContent, newContent: answer.newContent }, note: null, retry: false };
};
