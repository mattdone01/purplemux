import type { TReadFailureReason } from '@/lib/timeline-read-failure';

// later_timeline_empty_on_error (#176 r1 (2)): what the timeline keeps after an older page and what its top shows, as
// pure functions, so a test fails if the failure is not kept or Retry stops showing.

/** The failure an older page left, with the loader that read it. */
export interface IFailedLoad<TLoader> {
  reason: TReadFailureReason;
  loader: TLoader;
}

/** What a finished older-page read leaves: its failure with its loader, or none after a page. */
export const nextFailedLoad = <TLoader>(reason: TReadFailureReason | null, loader: TLoader): IFailedLoad<TLoader> | null =>
  reason === null ? null : { reason, loader };

/** The failure that stands for `loader`: one that another loader (the session before) left does not. */
export const standingLoadFailure = <TLoader>(failed: IFailedLoad<TLoader> | null, loader: TLoader): TReadFailureReason | null =>
  failed !== null && failed.loader === loader ? failed.reason : null;

/** What the top of the timeline shows for older pages. */
export type TLoadOlderFace =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'button' }
  | { kind: 'failure'; reason: TReadFailureReason };

/**
 * A read in progress shows the loading rows. With older pages to read, a standing failure shows its reason and Retry in
 * place of "Load earlier messages"; with none, nothing shows.
 */
export const loadOlderFace = (hasMore: boolean, isLoadingMore: boolean, failure: TReadFailureReason | null): TLoadOlderFace => {
  if (isLoadingMore) return { kind: 'loading' };
  if (!hasMore) return { kind: 'none' };
  return failure ? { kind: 'failure', reason: failure } : { kind: 'button' };
};
