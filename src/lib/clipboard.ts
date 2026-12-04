/**
 * 텍스트를 클립보드에 복사한다.
 *
 * Secure context(HTTPS, localhost)에서는 표준 `navigator.clipboard.writeText`를 사용하고,
 * HTTP IP 등 비-secure context에서는 레거시 `document.execCommand('copy')`로 폴백한다.
 *
 * @returns 복사 성공 여부
 */
export const copyToClipboard = async (text: string): Promise<boolean> => {
  if (!text) return false;

  try {
    if (typeof window !== 'undefined' && window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }

    if (typeof document === 'undefined') return false;

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
};

/**
 * Copies text that arrives later, inside the user's gesture.
 *
 * Call it synchronously from the event handler (no `await` before it). Where the async clipboard
 * takes a `ClipboardItem` with a promise, the write starts inside the gesture and completes when
 * the text arrives. Elsewhere it waits for the text and writes it then. An empty text copies
 * nothing and leaves the clipboard unchanged.
 *
 * @returns whether the text was copied
 */
export const copyPendingText = async (pending: Promise<string>): Promise<boolean> => {
  const text = pending.catch(() => '');
  const canWriteItem =
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem !== 'undefined';

  if (canWriteItem) {
    let empty = false;
    const blob = text.then((value) => {
      if (!value) {
        empty = true;
        throw new Error('nothing to copy');
      }
      return new Blob([value], { type: 'text/plain' });
    });
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      if (empty) return false;
      // The browser refused a promised item; the plain write below needs only a focused page.
    }
  }

  const value = await text;
  return value ? copyToClipboard(value) : false;
};

