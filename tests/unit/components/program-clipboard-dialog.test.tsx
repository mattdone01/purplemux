import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import terminalMessages from '../../../messages/en/terminal.json';
import { PROGRAM_CLIPBOARD_COOLDOWN_MS, PROGRAM_CLIPBOARD_COPY_DELAY_MS } from '@/lib/terminal-clipboard-policy';

// Clipboard writes need a user gesture. The sheet for a program's OSC 52 request writes nothing
// when it renders or on Cancel; Copy writes the shown text once, and only after the copy delay.
// The alert-dialog parts are plain elements here that keep their props, so the test can press
// Copy and Cancel the way the browser would.

interface IButtonProps {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}

const parts = vi.hoisted(() => ({
  copy: null as IButtonProps | null,
  cancel: null as IButtonProps | null,
  root: null as { onOpenChange?: (open: boolean) => void } | null,
}));

vi.mock('@/components/ui/alert-dialog', async () => {
  const { createElement } = await import('react');
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    AlertDialog: (props: { children?: ReactNode; onOpenChange?: (open: boolean) => void }) => {
      parts.root = props;
      return createElement('div', null, props.children);
    },
    AlertDialogContent: box,
    AlertDialogHeader: box,
    AlertDialogFooter: box,
    AlertDialogTitle: box,
    AlertDialogDescription: box,
    AlertDialogAction: (props: IButtonProps) => {
      parts.copy = props;
      return createElement('button', { 'data-part': 'copy', disabled: props.disabled }, props.children);
    },
    AlertDialogCancel: (props: IButtonProps) => {
      parts.cancel = props;
      return createElement('button', { 'data-part': 'cancel' }, props.children);
    },
  };
});

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { default: ProgramClipboardDialog, ProgramClipboardRequestSheet } = await import('@/components/features/workspace/program-clipboard-dialog');
const { default: useProgramClipboardStore } = await import('@/hooks/use-program-clipboard-store');

const writeText = vi.fn(async (_text: string) => {});

const intl = (node: ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{ terminal: terminalMessages }}>
      {node}
    </NextIntlClientProvider>,
  );

/**
 * The open request's sheet, as ProgramClipboardDialog mounts it. (A server render reads a zustand
 * store's initial state, so the dialog itself renders only its empty state here.)
 */
const render = () => {
  const { pending, dismiss } = useProgramClipboardStore.getState();
  return pending ? intl(<ProgramClipboardRequestSheet key={pending.id} request={pending} onClose={dismiss} />) : '';
};

const store = () => useProgramClipboardStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T07:00:00Z'));
  useProgramClipboardStore.setState({ pending: null, waiting: null, closedAt: Number.NEGATIVE_INFINITY });
  parts.copy = parts.cancel = parts.root = null;
  writeText.mockClear();
  toast.success.mockClear();
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the program clipboard sheet', () => {
  it('the dialog renders nothing without a request', () => {
    expect(intl(<ProgramClipboardDialog />)).toBe('');
  });

  it('shows the whole text and writes nothing when it renders; Copy starts disabled', () => {
    expect(store().request('one\ntwo')).toBe(true);
    const html = render();
    expect(html).toContain('one\ntwo');
    expect(html).toContain('7 characters');
    expect(parts.copy?.disabled).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('Copy writes the shown text once, after the copy delay', async () => {
    store().request('one\ntwo');
    render();
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS);
    parts.copy!.onClick!();
    parts.copy!.onClick!();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('one\ntwo');
    expect(store().pending).toBeNull();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });

  it('Copy before the copy delay writes nothing and keeps the request open', () => {
    store().request('early');
    render();
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS - 1);
    parts.copy!.onClick!();
    expect(writeText).not.toHaveBeenCalled();
    expect(store().pending?.text).toBe('early');
  });

  it('Cancel, or a close of the dialog, writes nothing and ends the request', () => {
    store().request('no');
    render();
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS);
    parts.cancel!.onClick!();
    expect(store().pending).toBeNull();
    store().request('no again');
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COOLDOWN_MS);
    render();
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS);
    parts.root!.onOpenChange!(false);
    expect(store().pending).toBeNull();
    expect(store().confirm('no again')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe('useProgramClipboardStore', () => {
  it('holds one request; another is refused while its sheet is open', () => {
    expect(store().request('first')).toBe(true);
    expect(store().request('second')).toBe(false);
    expect(store().pending).toMatchObject({ text: 'first' });
  });

  it('confirms only the text the sheet showed: a mismatch copies nothing and closes the request', () => {
    store().request('the text');
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS);
    expect(store().confirm('other text')).toBeNull();
    expect(store().pending).toBeNull();
  });

  it('after a sheet closes, the next request waits out the cooldown; one more is refused meanwhile', () => {
    store().request('first');
    store().dismiss();
    expect(store().request('second')).toBe(true);
    expect(store().pending).toBeNull();
    expect(store().request('third')).toBe(false);
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COOLDOWN_MS - 1);
    expect(store().pending).toBeNull();
    vi.advanceTimersByTime(1);
    expect(store().pending).toMatchObject({ text: 'second' });
    expect(store().waiting).toBeNull();
  });

  it('each sheet gets a new id, so each one starts with Copy disabled', () => {
    store().request('a');
    const first = store().pending!.id;
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COPY_DELAY_MS);
    expect(store().confirm('a')).toBe('a');
    vi.advanceTimersByTime(PROGRAM_CLIPBOARD_COOLDOWN_MS);
    store().request('b');
    expect(store().pending!.id).not.toBe(first);
  });
});
