import type { IOwnerGateFinding } from '@/lib/mission-owner-gate';
import type {
  IMissionAttentionItem,
  IMissionEventDefect,
  IMissionFollowUpRefusal,
  IMissionQuestionChanges,
  IMissionRun,
} from '@/types/mission-control';

export type TMissionErrorCode =
  | 'invalid-request'
  | 'question-invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  /** A second open item for one NEEDS-DECISION line (`nd-<lineKey>`, ADR-0041 §2): `current` is the open one. */
  | 'already-open'
  /** The owner gate in block mode (rule 5): `detail.ownerGate` names each rule, what it measured and what it expected. */
  | 'owner-gate-refused'
  /** mc-receipts: a pin needs the answer acknowledged first; the message names the ack command. */
  | 'not-acknowledged'
  /** mc-receipts: an unpin needs a live pin. */
  | 'not-pinned'
  /** mc-receipts: `mission.receipt.mode` is block and the ack carries no receipt text. */
  | 'receipt-required'
  /** The named agent's processes or host could not be read: nothing was written, and the same batch can be sent again. */
  | 'target-unknown'
  | 'storage-unavailable';

const MISSION_CONTROL_ERROR_BRAND = Symbol.for('purplemux.mission-control-error');
const ERROR_STATUS: Record<TMissionErrorCode, number> = {
  'invalid-request': 400,
  'question-invalid': 400,
  unauthorized: 401,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
  'already-open': 409,
  'owner-gate-refused': 403,
  'not-acknowledged': 409,
  'not-pinned': 409,
  'receipt-required': 400,
  'target-unknown': 503,
  'storage-unavailable': 503,
};

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null;

const isMissionCurrent = (value: unknown): value is IMissionAttentionItem | IMissionRun => {
  if (!isRecord(value)
    || typeof value.id !== 'string'
    || typeof value.workspaceId !== 'string'
    || !Number.isSafeInteger(value.revision)
    || typeof value.state !== 'string') return false;

  if ('runId' in value) {
    return typeof value.runId === 'string'
      && typeof value.title === 'string'
      && ['candidate', 'open', 'answered', 'resolved', 'cancelled'].includes(value.state);
  }
  return typeof value.objective === 'string'
    && ['running', 'waiting', 'completed', 'cancelled'].includes(value.state);
};

/** What a refusal carries beyond its message: the defects of a question, or what changed under an answer. */
export interface IMissionErrorDetail {
  defects?: IMissionEventDefect[];
  changes?: IMissionQuestionChanges;
  /** Why a follow-up was refused (ADR-0037 amendment D2): the 409 body's `followsUp`. */
  followsUp?: IMissionFollowUpRefusal;
  /** Each owner-gate rule the item broke (rule 5). */
  ownerGate?: IOwnerGateFinding[];
}

export class MissionControlError extends Error {
  readonly status: number;
  readonly code: TMissionErrorCode;
  readonly current?: IMissionAttentionItem | IMissionRun;
  readonly detail?: IMissionErrorDetail;

  constructor(
    status: number,
    code: TMissionErrorCode,
    message: string,
    current?: IMissionAttentionItem | IMissionRun,
    detail?: IMissionErrorDetail,
  ) {
    super(message);
    Object.defineProperty(this, MISSION_CONTROL_ERROR_BRAND, { value: true });
    this.name = 'MissionControlError';
    this.status = status;
    this.code = code;
    this.current = current;
    this.detail = detail;
  }
}

/** Recognize domain errors across the custom-server and Next bundle module graphs. */
export const isMissionControlError = (error: unknown): error is MissionControlError => {
  if (!isRecord(error)) return false;
  try {
    const code = error.code;
    return error[MISSION_CONTROL_ERROR_BRAND] === true
      && typeof code === 'string'
      && Object.hasOwn(ERROR_STATUS, code)
      && error.status === ERROR_STATUS[code as TMissionErrorCode]
      && typeof error.message === 'string'
      && (error.current === undefined || isMissionCurrent(error.current));
  } catch {
    return false;
  }
};

export const invalidMissionRequest = (message: string): never => {
  throw new MissionControlError(400, 'invalid-request', message);
};

export const missionConflict = (
  message: string,
  current?: IMissionAttentionItem | IMissionRun,
  detail?: IMissionErrorDetail,
): never => {
  throw new MissionControlError(409, 'conflict', message, current, detail);
};

export const missionNotFound = (message: string): never => {
  throw new MissionControlError(404, 'not-found', message);
};
