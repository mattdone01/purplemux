import type { DragEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import useFileDrop from '@/hooks/use-file-drop';

const { uploadImage, sendWebPrompt, toastError } = vi.hoisted(() => ({ uploadImage: vi.fn(), sendWebPrompt: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/upload-image-client', () => ({ isImageFile: (file: File) => file.type.startsWith('image/'), uploadImage }));
vi.mock('@/lib/web-prompt-client', () => ({ sendWebPrompt }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

// The real hook, rendered once. The pane can show another tab when the upload ends.

type TDrop = ReturnType<typeof useFileDrop>;
type TOptions = Parameters<typeof useFileDrop>[0];
const Probe = ({ options, onHook }: { options: TOptions; onHook: (hook: TDrop) => void }) => {
  onHook(useFileDrop(options));
  return null;
};

const makePane = () => {
  const typed: string[] = [];
  const focus = vi.fn();
  const state = { pane: { tabId: 'tab-a' as string | null, sessionName: 'pt-a' as string | null }, open: true };
  const seen: TDrop[] = [];
  const options: TOptions = {
    sendStdin: (data) => { if (state.open) typed.push(`${state.pane.tabId} ${data}`); return state.open; },
    focus,
    pane: () => ({ ...state.pane }),
    wsId: 'ws-1',
    tabId: 'tab-a',
  };
  renderToStaticMarkup(<Probe options={options} onHook={(hook) => { seen.push(hook); }} />);
  const drop = async (during: () => void = () => {}) => {
    uploadImage.mockImplementation(async (file: File) => { during(); return { path: `/up/${file.name}` }; });
    const files = [new File(['x'], 'a b.png', { type: 'image/png' }), new File(['y'], 'c.png', { type: 'image/png' })];
    seen[0].handleDrop({ preventDefault: () => {}, dataTransfer: { files } } as unknown as DragEvent);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { typed, focus, state, drop };
};

const PATHS = '/up/a\\ b.png /up/c.png';

beforeEach(() => {
  vi.clearAllMocks();
  sendWebPrompt.mockResolvedValue(undefined);
});

describe('an image dropped on a terminal', () => {
  it('its path is pasted into the tab of the drop, which gets the focus', async () => {
    const { typed, focus, drop } = makePane();
    await drop();
    expect(typed).toEqual([`tab-a \x1b[200~${PATHS}\x1b[201~`]);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(sendWebPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ['another tab', { tabId: 'tab-b', sessionName: 'pt-b' }],
    ['another session of the tab', { tabId: 'tab-a', sessionName: 'pt-a2' }],
    ['a browser tab', { tabId: 'tab-web', sessionName: null }],
  ])('goes to the tab of the drop by name, with no Enter and no focus, when the pane shows %s after the upload', async (_name, pane) => {
    const { typed, focus, state, drop } = makePane();
    await drop(() => { state.pane = pane; });
    expect(typed).toEqual([]);
    expect(focus).not.toHaveBeenCalled();
    expect(sendWebPrompt.mock.calls).toEqual([
      [{ workspaceId: 'ws-1', tabId: 'tab-a', sessionName: 'pt-a' }, PATHS, { submit: false, literalPaste: true }],
    ]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('goes by name when the socket is not open, and a failure is shown', async () => {
    const { state, drop } = makePane();
    sendWebPrompt.mockRejectedValue(new Error('not confirmed'));
    await drop(() => { state.open = false; });
    expect(sendWebPrompt).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('not confirmed');
  });
});
