import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyPendingText } from '@/lib/clipboard';

// Copy-on-select asks the server for the text, so the text arrives after the mouse-up. The write
// must still start inside the mouse-up: copyPendingText hands the browser a ClipboardItem whose
// value is a promise, synchronously, and never writes an empty or failed selection.

class FakeClipboardItem {
  constructor(public readonly data: Record<string, Promise<Blob>>) {}
}

const deferred = () => {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

interface IClipboardStub {
  write: ReturnType<typeof vi.fn>;
  writeText: ReturnType<typeof vi.fn>;
  written: string[];
}

const stubBrowser = ({ item = true, refuseItem = false } = {}): IClipboardStub => {
  const written: string[] = [];
  const write = vi.fn(async (items: FakeClipboardItem[]) => {
    const blob = await items[0].data['text/plain'];
    if (refuseItem) throw new Error('NotAllowedError');
    written.push(await blob.text());
  });
  const writeText = vi.fn(async (text: string) => { written.push(text); });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('navigator', { clipboard: { write, writeText } });
  if (item) vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  return { write, writeText, written };
};

describe('copyPendingText', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('starts the write inside the gesture, before the text arrives', async () => {
    const clip = stubBrowser();
    const text = deferred();
    const done = copyPendingText(text.promise);
    expect(clip.write).toHaveBeenCalledTimes(1);
    expect(clip.written).toEqual([]);
    text.resolve('ls -la ✓');
    expect(await done).toBe(true);
    expect(clip.written).toEqual(['ls -la ✓']);
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it('an empty selection leaves the clipboard unchanged', async () => {
    const clip = stubBrowser();
    expect(await copyPendingText(Promise.resolve(''))).toBe(false);
    expect(clip.written).toEqual([]);
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it('a failed request leaves the clipboard unchanged', async () => {
    const clip = stubBrowser();
    const text = deferred();
    const done = copyPendingText(text.promise);
    text.reject(new Error('socket closed'));
    expect(await done).toBe(false);
    expect(clip.written).toEqual([]);
    expect(clip.writeText).not.toHaveBeenCalled();
  });

  it('when the browser refuses a promised item, it writes the text plainly', async () => {
    const clip = stubBrowser({ refuseItem: true });
    expect(await copyPendingText(Promise.resolve('echo ok'))).toBe(true);
    expect(clip.writeText).toHaveBeenCalledWith('echo ok');
    expect(clip.written).toEqual(['echo ok']);
  });

  it('without ClipboardItem, it waits for the text and writes it plainly', async () => {
    const clip = stubBrowser({ item: false });
    expect(await copyPendingText(Promise.resolve('pwd'))).toBe(true);
    expect(clip.write).not.toHaveBeenCalled();
    expect(clip.written).toEqual(['pwd']);
  });
});
