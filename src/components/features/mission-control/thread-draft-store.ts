import { useSyncExternalStore } from 'react';
import {
  attachmentRefusalText,
  clientAttachmentRefusal,
} from '@/components/features/mission-control/answers-model';
import { createMissionSubmissionId } from '@/components/features/mission-control/mission-control-utils';
import type { IMissionAttachment, IMissionCommentResponse } from '@/types/mission-control';

/**
 * The reply composer's drafts, one per item, outside React (ADR-0051 §7): a 5 s poll, a re-render or a remount never
 * clears the text. The text and the submission id also go to sessionStorage, so a reload keeps them; a file does not
 * (the browser cannot store it), and a reload drops the files still to send.
 */

export type TDraftFileState = 'uploading' | 'ready' | 'refused' | 'failed';

export interface IDraftFile {
  key: string;
  name: string;
  size: number;
  state: TDraftFileState;
  attachment: IMissionAttachment | null;
  error: string | null;
}

export interface IThreadDraft {
  text: string;
  submissionId: string;
  files: IDraftFile[];
  status: 'idle' | 'sending' | 'error';
  error: string | null;
  /** The content and id of the last send that failed: it may have reached the server (review r2, item 2). */
  lastSent: ISentContent | null;
}

export interface ISentContent {
  submissionId: string;
  text: string;
  attachmentIds: string[];
}

/** What a send of this draft would post: the trimmed text and the ready files' ids, in order. */
const contentOf = (draft: Pick<IThreadDraft, 'text' | 'files'>): Omit<ISentContent, 'submissionId'> => ({
  text: draft.text.trim(),
  attachmentIds: draft.files.flatMap((file) => (file.attachment ? [file.attachment.id] : [])),
});

const sameContent = (left: Omit<ISentContent, 'submissionId'>, right: Omit<ISentContent, 'submissionId'>): boolean =>
  left.text === right.text && left.attachmentIds.length === right.attachmentIds.length
  && left.attachmentIds.every((id, index) => id === right.attachmentIds[index]);

/**
 * The server holds one content per submission id, and a failed send may have reached it. So after a failed send, the
 * draft uses the failed send's id only while its content is the content sent: a resend of it is then a safe replay.
 * Any other content takes a new id, so it never meets a 409 for the earlier content (review r2, item 2).
 */
export const settleSubmission = (draft: IThreadDraft): IThreadDraft => {
  const sent = draft.lastSent;
  if (!sent) return draft;
  if (sameContent(contentOf(draft), sent)) return draft.submissionId === sent.submissionId ? draft : { ...draft, submissionId: sent.submissionId };
  return draft.submissionId === sent.submissionId ? { ...draft, submissionId: createMissionSubmissionId() } : draft;
};

const STORAGE_PREFIX = 'pmux:mission-thread-draft:';
const drafts = new Map<string, IThreadDraft>();
const listeners = new Set<() => void>();
/** The File behind each chip, for a retry; memory only. */
const fileBodies = new Map<string, File>();
let fileSeq = 0;

const storage = (): Storage | null => {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
};

const emptyDraft = (): IThreadDraft => ({ text: '', submissionId: createMissionSubmissionId(), files: [], status: 'idle', error: null, lastSent: null });

const restore = (itemId: string): IThreadDraft => {
  const raw = storage()?.getItem(`${STORAGE_PREFIX}${itemId}`);
  if (!raw) return emptyDraft();
  try {
    const saved = JSON.parse(raw) as { text?: unknown; submissionId?: unknown };
    if (typeof saved.text === 'string' && typeof saved.submissionId === 'string') {
      return { ...emptyDraft(), text: saved.text, submissionId: saved.submissionId };
    }
  } catch {
    // A value this page did not write: start empty.
  }
  return emptyDraft();
};

export const getThreadDraft = (itemId: string): IThreadDraft => {
  let draft = drafts.get(itemId);
  if (!draft) {
    draft = restore(itemId);
    drafts.set(itemId, draft);
  }
  return draft;
};

const setDraft = (itemId: string, update: (draft: IThreadDraft) => IThreadDraft): IThreadDraft => {
  const next = settleSubmission(update(getThreadDraft(itemId)));
  drafts.set(itemId, next);
  const saved = storage();
  if (saved) {
    if (next.text) saved.setItem(`${STORAGE_PREFIX}${itemId}`, JSON.stringify({ text: next.text, submissionId: next.submissionId }));
    else saved.removeItem(`${STORAGE_PREFIX}${itemId}`);
  }
  for (const listener of listeners) listener();
  return next;
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useThreadDraft = (itemId: string): IThreadDraft =>
  useSyncExternalStore(subscribe, () => getThreadDraft(itemId), () => getThreadDraft(itemId));

/** An edit clears a failed send's message; the submission id follows the content (`settleSubmission`). */
const edited = (draft: IThreadDraft): Pick<IThreadDraft, 'status' | 'error'> => ({
  status: draft.status === 'sending' ? 'sending' : 'idle',
  error: null,
});

export const setThreadDraftText = (itemId: string, text: string): void => {
  setDraft(itemId, (draft) => (draft.text === text ? draft : { ...draft, ...edited(draft), text }));
};

export const removeDraftFile = (itemId: string, key: string): void => {
  fileBodies.delete(key);
  setDraft(itemId, (draft) => ({ ...draft, ...edited(draft), files: draft.files.filter((file) => file.key !== key) }));
};

/** For tests: forget every draft. */
export const resetThreadDrafts = (): void => {
  drafts.clear();
  fileBodies.clear();
};

export type TUploadResult =
  | { ok: true; attachment: IMissionAttachment }
  | { ok: false; refused: boolean; message: string };

/** One raw upload, as `upload-file.ts` takes it: the name in `x-pmux-filename`, the bytes as the body. */
export const uploadMissionAttachment = async (file: File, fetcher: typeof fetch = fetch): Promise<TUploadResult> => {
  let response: Response;
  try {
    response = await fetcher('/api/mission-control/attachments', {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-pmux-filename': encodeURIComponent(file.name), Accept: 'application/json' },
      body: file,
    });
  } catch (error) {
    return { ok: false, refused: false, message: `The upload failed: ${error instanceof Error ? error.message : 'network error'}.` };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.ok && body && typeof body === 'object' && 'id' in body) return { ok: true, attachment: body as IMissionAttachment };
  const served = (body && typeof body === 'object' ? body : {}) as { reason?: string; error?: string };
  if (served.reason) return { ok: false, refused: true, message: attachmentRefusalText(served.reason, served.error ?? 'The server refused the file.') };
  return { ok: false, refused: false, message: `The upload failed (HTTP ${response.status}).` };
};

const uploadInto = async (itemId: string, key: string, file: File, upload: (file: File) => Promise<TUploadResult>): Promise<void> => {
  const result = await upload(file);
  setDraft(itemId, (draft) => ({
    ...draft,
    files: draft.files.map((entry) => {
      if (entry.key !== key) return entry;
      if (result.ok) return { ...entry, state: 'ready', attachment: result.attachment, error: null };
      return { ...entry, state: result.refused ? 'refused' : 'failed', attachment: null, error: result.message };
    }),
  }));
};

/** Add files from the picker, a drop or a paste: each is checked, then uploaded; a refusal stays as a chip with its reason. */
export const addDraftFiles = async (
  itemId: string,
  files: File[],
  upload: (file: File) => Promise<TUploadResult> = (file) => uploadMissionAttachment(file),
): Promise<void> => {
  const work: Array<Promise<void>> = [];
  for (const file of files) {
    fileSeq += 1;
    const key = `file-${fileSeq}`;
    const refusal = clientAttachmentRefusal(file);
    fileBodies.set(key, file);
    setDraft(itemId, (draft) => ({
      ...draft,
      ...edited(draft),
      files: [...draft.files, { key, name: file.name, size: file.size, state: refusal ? 'refused' : 'uploading', attachment: null, error: refusal }],
    }));
    if (!refusal) work.push(uploadInto(itemId, key, file, upload));
  }
  await Promise.all(work);
};

/** Try a failed upload again (a refusal is final: the same file would be refused again). */
export const retryDraftFile = async (
  itemId: string,
  key: string,
  upload: (file: File) => Promise<TUploadResult> = (file) => uploadMissionAttachment(file),
): Promise<void> => {
  const file = fileBodies.get(key);
  if (!file) return;
  setDraft(itemId, (draft) => ({ ...draft, files: draft.files.map((entry) => (entry.key === key ? { ...entry, state: 'uploading', error: null } : entry)) }));
  await uploadInto(itemId, key, file, upload);
};

/** Whether Send may run: text or a ready file, no upload in flight, no refused or failed chip, not already sending. */
export const canSendDraft = (draft: IThreadDraft): boolean =>
  draft.status !== 'sending'
  && draft.files.every((file) => file.state === 'ready')
  && (draft.text.trim().length > 0 || draft.files.length > 0);

export type TPostComment = (itemId: string, body: { submissionId: string; text: string; attachmentIds: string[] }) => Promise<Response>;

const postComment: TPostComment = (itemId, body) => fetch(`/api/mission-control/items/${encodeURIComponent(itemId)}/comments`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify(body),
});

/**
 * What stays in the composer after a send succeeds (review r1, finding 3): what the owner typed or attached while the
 * send was in flight. Text typed after the sent text keeps only the new part; text otherwise changed is kept whole for
 * the owner to edit. Either way it takes a new submission id, since the sent one now names the sent content.
 */
export const keptAfterSend = (sent: IThreadDraft, current: IThreadDraft): IThreadDraft => {
  const sentKeys = new Set(sent.files.map((file) => file.key));
  const files = current.files.filter((file) => !sentKeys.has(file.key));
  let text = '';
  if (current.text !== sent.text) text = current.text.startsWith(sent.text) ? current.text.slice(sent.text.length).trimStart() : current.text;
  return { ...emptyDraft(), text, files };
};

/**
 * Send the draft. On success the draft keeps only what was typed or attached during the send, with a new submission
 * id; on failure the text and the files stay with the reason, and the same submission id makes a resend safe.
 */
export const sendThreadDraft = async (itemId: string, post: TPostComment = postComment): Promise<IMissionCommentResponse | null> => {
  const draft = getThreadDraft(itemId);
  if (!canSendDraft(draft)) return null;
  setDraft(itemId, (current) => ({ ...current, status: 'sending', error: null }));
  const body: ISentContent = { submissionId: draft.submissionId, ...contentOf(draft) };
  try {
    const response = await post(itemId, body);
    const served = await response.json().catch(() => null) as (IMissionCommentResponse & { error?: string }) | null;
    if (!response.ok || !served?.comment) {
      throw new Error(served?.error ?? `HTTP ${response.status}`);
    }
    for (const file of draft.files) fileBodies.delete(file.key);
    setDraft(itemId, (current) => keptAfterSend(draft, current));
    return served;
  } catch (error) {
    // The draft may have changed during the send: `settleSubmission` gives it a new id unless it is still the sent content.
    setDraft(itemId, (current) => ({
      ...current,
      lastSent: body,
      status: 'error',
      error: `The reply was not sent: ${error instanceof Error ? error.message : 'network error'}. Your text is kept; send again.`,
    }));
    return null;
  }
};
