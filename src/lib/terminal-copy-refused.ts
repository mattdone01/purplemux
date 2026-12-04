import type { TSelectionCheck } from '@/lib/terminal-selection-verify';

/** Where a refused copy is told: the message text, the toast, and the id that replaces the copy toast. */
export interface ICopyRefusedNotice {
  t: (key: 'copySelectionMismatch') => string;
  toastError: (message: string, options: { id: string }) => void;
  toastId: string;
}

/**
 * A drag copy was refused: the server's text was not the selection on screen, so nothing was copied
 * (src/lib/terminal-clipboard-wiring.ts). The user sees one sentence for every reason; the log holds
 * positions and counts only, never the copied text. Nothing here writes the clipboard.
 */
export const notifyCopyRefused = (check: Extract<TSelectionCheck, { ok: false }>, notice: ICopyRefusedNotice): void => {
  console.warn('[terminal] copy refused: the copied text does not match the selection on screen', {
    reason: check.reason,
    at: check.at,
    matchedChars: check.matchedChars,
    replyChars: check.replyChars,
    selection: check.selection,
  });
  notice.toastError(notice.t('copySelectionMismatch'), { id: notice.toastId });
};
