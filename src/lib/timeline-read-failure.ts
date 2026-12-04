// later_timeline_empty_on_error (GATES, from #172 r1 Q3): a transcript read that failed for another reason than a
// refusal or a file not written yet is served as an error the client can retry, never as an empty page or zero counts.
// This module owns that vocabulary: the error word of the 503 body, and the label map from a failure code to the words
// the face shows. It runs on both sides: its imports, the agent side's down codes and the lane codes, are modules with no
// runtime import (a test pins that).

import { AGENT_SIDE_DOWN_CODES } from '@/lib/agent-side/refusing';
import { AGENT_FS_BUSY, AGENT_FS_NOT_ANSWERING } from '@/lib/agent-side/types';

/** The `error` of a timeline route's 503 body; `code` names the failed read (ITranscriptSource.failure). */
export const READ_FAILED = 'read-failed';

export interface IReadFailedBody {
  error: typeof READ_FAILED;
  code: string;
}

/** Why a transcript read failed, as the face names it: a label key, never the code. */
export type TReadFailureReason = 'runner' | 'timeout' | 'access' | 'unknown';

/** The runner label covers every code of a call that no agent side could take (ENOAGENTSIDE, ERUNNERDOWN, ERUNNERLOST). */
const READ_FAILURE_REASONS: Readonly<Record<string, TReadFailureReason>> = {
  ...Object.fromEntries([...AGENT_SIDE_DOWN_CODES].map((code): [string, TReadFailureReason] => [code, 'runner'])),
  ETIMEDOUT: 'timeout',
  EAGAIN: 'timeout',
  // The runner's mount lanes (later_runner_hung_fs): the mount did not answer, or no slot came free. A read later can work.
  [AGENT_FS_NOT_ANSWERING]: 'timeout',
  [AGENT_FS_BUSY]: 'timeout',
  EACCES: 'access',
  EPERM: 'access',
};

/** The label key of a failure code; a code the map does not name is 'unknown' (own-property check). */
export const readFailureReason = (code: unknown): TReadFailureReason =>
  typeof code === 'string' && Object.hasOwn(READ_FAILURE_REASONS, code) ? READ_FAILURE_REASONS[code] : 'unknown';

/** Whether a response body is a timeline route's read failure (the contract's field, not any non-OK answer). */
export const isReadFailedBody = (body: unknown): body is IReadFailedBody =>
  typeof body === 'object' && body !== null && Object.hasOwn(body, 'error') && Object.hasOwn(body, 'code')
  && (body as { error: unknown }).error === READ_FAILED && typeof (body as { code: unknown }).code === 'string';

/** A live timeline error (`timeline:error`) as the client receives it; `readCode` comes with code 'read-failed'. */
export interface ITimelineErrorPayload {
  code: string;
  message: string;
  readCode?: string;
}

/** The reason of a live read failure (code 'read-failed'), or null for any other timeline error. */
export const timelineReadFailure = (error: ITimelineErrorPayload): TReadFailureReason | null =>
  error.code === READ_FAILED ? readFailureReason(error.readCode) : null;

/** How the timeline shows a live read failure: in place of the timeline, as a banner over the entries held, or not. */
export type TLiveReadFailureFace =
  | { kind: 'none' }
  | { kind: 'state'; reason: TReadFailureReason }
  | { kind: 'banner'; reason: TReadFailureReason };

/**
 * With no entries held, the failure takes the place of the skeleton and of the empty timeline. With entries held they
 * stay and a banner names the failure, except while the connection banners show (their Retry reads again too).
 */
export const liveReadFailureFace = (
  failure: TReadFailureReason | null, hasEntries: boolean, connectionLost: boolean,
): TLiveReadFailureFace => {
  if (failure === null) return { kind: 'none' };
  if (!hasEntries) return { kind: 'state', reason: failure };
  return connectionLost ? { kind: 'none' } : { kind: 'banner', reason: failure };
};

/** The timeline.json key of each reason: the words under the failure sentence. */
export const READ_FAILURE_LABEL_KEYS: Readonly<Record<TReadFailureReason, string>> = {
  runner: 'readFailureRunner',
  timeout: 'readFailureTimeout',
  access: 'readFailureAccess',
  unknown: 'readFailureUnknown',
};

/** The part of a fetch answer the readers below use. */
export interface IFetchAnswer {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

/**
 * What the timeline does with the answer to an older page: a page; a failure to show with Retry (a 5xx, the read-failed
 * 503 with its reason, or a body that does not parse), which keeps the cursor and hasMore; or nothing (a 4xx, as before).
 */
export type TLoadOlderAnswer = { kind: 'page'; body: unknown } | { kind: 'failed'; reason: TReadFailureReason } | { kind: 'ignored' };

export const readLoadOlderAnswer = async (res: IFetchAnswer): Promise<TLoadOlderAnswer> => {
  if (!res.ok && res.status < 500) return { kind: 'ignored' };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'failed', reason: 'unknown' };
  }
  if (res.ok) return { kind: 'page', body };
  return { kind: 'failed', reason: isReadFailedBody(body) ? readFailureReason(body.code) : 'unknown' };
};
