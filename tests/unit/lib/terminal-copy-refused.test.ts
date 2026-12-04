import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyCopyRefused, type ICopyRefusedNotice } from '@/lib/terminal-copy-refused';
import type { TSelectionMismatch } from '@/lib/terminal-selection-verify';

// Every reason the selection check can refuse with. A reason added to TSelectionMismatch fails tsc here
// until it is listed, so each one is tested.
const REASONS = Object.keys({
  char: true,
  'newline-before-row-end': true,
  tab: true,
  'past-screen': true,
  'end-after-selection': true,
  'text-left-out': true,
  'hidden-text': true,
} satisfies Record<TSelectionMismatch, true>) as TSelectionMismatch[];

const refusal = (reason: TSelectionMismatch) => ({
  ok: false as const,
  reason,
  at: { col: 4, row: 1 },
  matchedChars: 3,
  replyChars: 9,
  selection: { from: { col: 1, row: 1 }, to: { col: 9, row: 1 } },
});

const notice = () => {
  const shown: { message: string; id: string }[] = [];
  const value: ICopyRefusedNotice = {
    t: (key) => `t:${key}`,
    toastError: (message, options) => shown.push({ message, id: options.id }),
    toastId: 'terminal-copy',
  };
  return { value, shown };
};

describe('notifyCopyRefused', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(REASONS)('%s: one copySelectionMismatch toast, a log of positions and counts, no clipboard call', async (reason) => {
    const write = vi.fn();
    const writeText = vi.fn();
    // A secure window with ClipboardItem: the project's clipboard helpers would reach the stubbed navigator.
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('ClipboardItem', class {});
    vi.stubGlobal('navigator', { clipboard: { write, writeText } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { value, shown } = notice();

    notifyCopyRefused(refusal(reason), value);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shown).toEqual([{ message: 't:copySelectionMismatch', id: 'terminal-copy' }]);
    expect(warn).toHaveBeenCalledTimes(1);
    const [, detail] = warn.mock.calls[0] as [string, Record<string, unknown>];
    // Positions and counts only: the log never holds the copied text.
    expect(detail).toEqual({
      reason,
      at: { col: 4, row: 1 },
      matchedChars: 3,
      replyChars: 9,
      selection: { from: { col: 1, row: 1 }, to: { col: 9, row: 1 } },
    });
    expect(write).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });
});
