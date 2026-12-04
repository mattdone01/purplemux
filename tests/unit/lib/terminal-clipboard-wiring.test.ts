import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The addon ships as a browser UMD bundle that reads `self` when it loads; the suite runs in node.
vi.hoisted(() => {
  (globalThis as { self?: unknown }).self ??= globalThis;
});

import type { ITerminalAddon } from '@xterm/xterm';
import {
  attachTerminalClipboard,
  type IMouseLike,
  type IMouseTarget,
  type ITerminalClipboardDeps,
} from '@/lib/terminal-clipboard-wiring';

// Clipboard writes need a user gesture. Every clipboard path of the web terminal goes through
// attachTerminalClipboard, which use-terminal.ts calls once per terminal: these tests drive it with
// a fake terminal and the real ClipboardAddon, policy provider and copyPendingText.

type TListener = (event: IMouseLike) => void;

const target = () => {
  const listeners = new Map<string, Set<TListener>>();
  const value: IMouseTarget = {
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
  };
  const fire = (type: 'mousedown' | 'mouseup', event: Partial<IMouseLike> & { clientX: number; clientY: number }) => {
    for (const listener of listeners.get(type) ?? []) listener({ button: 0, shiftKey: false, ...event });
  };
  const count = () => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  return { value, fire, count };
};

/** 20 columns of 10 px and 6 rows of 20 px, at the page origin: a pointer at x=10 is column 0, x=60 column 5. */
const COLS = 20;
const ROWS = 6;
const BOX = { left: 0, top: 0, width: 200, height: 120 };

/**
 * An xterm.js buffer that shows [rows] (ASCII only), at viewport 0, in default colours, except the columns in
 * [styles]: 'concealed' (SGR 8), 'boldRedOnRed' (bold, palette red on palette red) or 'rgb101010' (true colour
 * #101010 on the default background).
 */
type TCellStyle = 'concealed' | 'boldRedOnRed' | 'rgb101010';
const P16 = 0x1000000;
const RGB = 0x3000000;
const bufferOf = (rows: string[], styles: Record<number, TCellStyle> = {}) => ({
  viewportY: 0,
  getLine: (y: number) => {
    const text = rows[y] ?? '';
    return {
      getCell: (x: number) => {
        const style = styles[x];
        const red = style === 'boldRedOnRed';
        return {
          getChars: () => text[x] ?? '',
          getWidth: () => 1,
          isInvisible: () => (style === 'concealed' ? 1 : 0),
          isInverse: () => 0,
          isBold: () => (red ? 1 : 0),
          isDim: () => 0,
          getFgColorMode: () => (red ? P16 : style === 'rgb101010' ? RGB : 0),
          getFgColor: () => (red ? 1 : style === 'rgb101010' ? 0x101010 : -1),
          getBgColorMode: () => (red ? P16 : 0),
          getBgColor: () => (red ? 1 : -1),
        };
      },
    };
  },
});

/** The part of xterm.js the addon and the drag listeners use; OSC 52 reaches the addon's handler. */
const fakeTerminal = (mouseTrackingMode = 'drag') => {
  let osc: ((data: string) => boolean | Promise<boolean>) | null = null;
  const terminal = {
    modes: { mouseTrackingMode },
    cols: COLS,
    rows: ROWS,
    buffer: { active: bufferOf(['hello world foo bar']) },
    options: { theme: { foreground: '#e0e0e0', background: '#101010' } },
    parser: {
      registerOscHandler: (code: number, handler: (data: string) => boolean | Promise<boolean>) => {
        expect(code).toBe(52);
        osc = handler;
        return { dispose: () => {} };
      },
    },
    input: vi.fn(),
    loadAddon(addon: ITerminalAddon) {
      addon.activate(this as never);
    },
  };
  return { terminal, osc: (data: string) => osc!(data) };
};

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

class FakeClipboardItem {
  constructor(readonly items: Record<string, Promise<Blob>>) {}
}

/** As a browser does: the write settles when every promised item does, and fails when one fails. */
const clipboard = {
  write: vi.fn(async (items: FakeClipboardItem[]) => {
    for (const item of items) await Promise.all(Object.values(item.items));
  }),
  writeText: vi.fn(async (_text: string) => {}),
  readText: vi.fn(async () => 'clipboard text'),
};

interface ISetup {
  promptAllowed?: boolean;
  mouseTrackingMode?: string;
  selection?: () => Promise<string>;
  screenBox?: typeof BOX | null;
}

const setup = (opts: ISetup = {}) => {
  const container = target();
  const win = target();
  const { terminal, osc } = fakeTerminal(opts.mouseTrackingMode);
  const events: string[] = [];
  const deps: ITerminalClipboardDeps = {
    container: container.value,
    window: win.value,
    promptAllowed: () => opts.promptAllowed ?? false,
    openPrompt: (text) => {
      events.push(`prompt:${text}`);
      return true;
    },
    notify: (outcome) => events.push(`notice:${outcome}`),
    onSelectionArm: () => events.push('arm'),
    requestSelection: () => opts.selection ?? (async () => 'hello'),
    onCopied: () => events.push('copied'),
    screenBox: () => (opts.screenBox === undefined ? BOX : opts.screenBox),
    onCopyRefused: (check) => events.push(`refused:${check.reason}`),
  };
  const dispose = attachTerminalClipboard(terminal, deps);
  return { container, win, osc, events, dispose, terminal };
};

beforeEach(() => {
  clipboard.write.mockClear();
  clipboard.writeText.mockClear();
  vi.stubGlobal('navigator', { clipboard });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
});
afterEach(() => vi.unstubAllGlobals());

const writes = () => clipboard.write.mock.calls.length + clipboard.writeText.mock.calls.length;

describe('a program\'s OSC 52 through the terminal (row 24)', () => {
  it('is refused by default: no clipboard write, one notice', async () => {
    const { osc, events } = setup();
    await osc(`c;${b64('echo from-program')}`);
    expect(writes()).toBe(0);
    expect(events).toEqual(['notice:blocked']);
  });

  it('with the prompt on, goes to the sheet with its exact text, and still writes nothing', async () => {
    const { osc, events } = setup({ promptAllowed: true });
    await osc(`c;${b64('ls -la # 한글')}`);
    expect(writes()).toBe(0);
    expect(events).toEqual(['prompt:ls -la # 한글']);
  });

  it('a read gets an empty answer, never the clipboard', async () => {
    const { osc, terminal } = setup({ promptAllowed: true });
    await osc('c;?');
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(terminal.input).toHaveBeenCalledWith('\x1b]52;c;\x07', false);
  });
});

describe('the drag copy writes only inside the mouse-up of a drag', () => {
  it('a press arms the selection and writes nothing; the mouse-up of a drag starts the write before it returns', async () => {
    const { container, win, events } = setup();
    container.fire('mousedown', { clientX: 10, clientY: 10 });
    expect(events).toEqual(['arm']);
    expect(writes()).toBe(0);

    win.fire('mouseup', { clientX: 60, clientY: 10 });
    // Synchronous: the write call is made inside the mouse-up handler, not after a later await.
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    const [item] = clipboard.write.mock.calls[0][0] as FakeClipboardItem[];
    expect(await (await item.items['text/plain']).text()).toBe('hello');
    await vi.waitFor(() => expect(events).toEqual(['arm', 'copied']));
  });

  it('a click (less than 4 px) writes nothing', () => {
    const { container, win } = setup();
    container.fire('mousedown', { clientX: 10, clientY: 10 });
    win.fire('mouseup', { clientX: 12, clientY: 12 });
    expect(writes()).toBe(0);
  });

  it('a mouse-up with no press in the terminal writes nothing', () => {
    const { win } = setup();
    win.fire('mouseup', { clientX: 60, clientY: 10 });
    expect(writes()).toBe(0);
  });

  it('Shift, another button, or no mouse tracking: no arm and no write', () => {
    for (const [press, mode] of [
      [{ clientX: 10, clientY: 10, shiftKey: true }, 'drag'],
      [{ clientX: 10, clientY: 10, button: 2 }, 'drag'],
      [{ clientX: 10, clientY: 10 }, 'none'],
    ] as const) {
      const { container, win, events } = setup({ mouseTrackingMode: mode });
      container.fire('mousedown', press);
      win.fire('mouseup', { clientX: 60, clientY: 10 });
      expect(events).toEqual([]);
    }
    expect(writes()).toBe(0);
  });

  it('a mouse-up with another button writes nothing', () => {
    const { container, win } = setup();
    container.fire('mousedown', { clientX: 10, clientY: 10 });
    win.fire('mouseup', { clientX: 60, clientY: 10, button: 1 });
    expect(writes()).toBe(0);
  });

  it('an empty reply leaves the clipboard unchanged and says nothing', async () => {
    const { container, win, events } = setup({ selection: async () => '' });
    container.fire('mousedown', { clientX: 10, clientY: 10 });
    win.fire('mouseup', { clientX: 60, clientY: 10 });
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(events).toEqual(['arm']);
  });

  it('dispose removes both listeners', () => {
    const { container, win, dispose } = setup();
    expect(container.count() + win.count()).toBe(2);
    dispose();
    expect(container.count() + win.count()).toBe(0);
  });
});

describe('copy verifies the selection: the server text must be the text shown between the two cells', () => {
  const drag = (ctx: ReturnType<typeof setup>) => {
    ctx.container.fire('mousedown', { clientX: 10, clientY: 10 });
    ctx.win.fire('mouseup', { clientX: 60, clientY: 10 });
  };

  it('a reply that is not the selection on screen copies nothing, with one refusal', async () => {
    const ctx = setup({ selection: async () => 'other text' });
    drag(ctx);
    // The write starts inside the mouse-up, with a text that never arrives: the browser keeps the clipboard.
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(ctx.events).toEqual(['arm', 'refused:char']);
  });

  it('the check reads the rows shown at the mouse-up, not the rows when the reply comes', async () => {
    let answer!: (text: string) => void;
    const ctx = setup({ selection: () => new Promise((resolve) => { answer = resolve; }) });
    drag(ctx);
    // The pane is drawn again after the copy, with other rows.
    (ctx.terminal.buffer as { active: unknown }).active = bufferOf(['other text']);
    answer('other');
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    expect(ctx.events).toEqual(['arm', 'refused:char']);
  });

  it('a no-break space reaches the clipboard as the ASCII space the user saw (S11c-blanks)', async () => {
    // The drag covers columns 0-4, "hi<U+00A0>#;": pasted as is, bash would take "hi<U+00A0>#" as one word and run
    // the text after the "#" that the screen shows as a comment.
    const ctx = setup({ selection: async () => 'hi\u00A0#;' });
    (ctx.terminal.buffer as { active: unknown }).active = bufferOf(['hi\u00A0#; echo RAN']);
    drag(ctx);
    const [item] = clipboard.write.mock.calls[0][0] as FakeClipboardItem[];
    expect(await (await item.items['text/plain']).text()).toBe('hi #;');
    await vi.waitFor(() => expect(ctx.events).toEqual(['arm', 'copied']));
  });

  it('a drag over concealed text copies nothing, with one refusal', async () => {
    // The drag covers columns 0-4, "hello"; "el" is concealed, so the user saw "h  lo".
    const ctx = setup({ selection: async () => 'hello' });
    (ctx.terminal.buffer as { active: unknown }).active = bufferOf(['hello world foo bar'], { 1: 'concealed', 2: 'concealed' });
    drag(ctx);
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    expect(ctx.events).toEqual(['arm', 'refused:hidden-text']);
  });

  it('reads the bold-colour option as xterm.js does: unset means bold red on red is drawn bright, and copies', async () => {
    const ctx = setup({ selection: async () => 'hello' });
    (ctx.terminal.buffer as { active: unknown }).active = bufferOf(['hello world foo bar'], { 1: 'boldRedOnRed', 2: 'boldRedOnRed' });
    drag(ctx);
    await vi.waitFor(() => expect(ctx.events).toEqual(['arm', 'copied']));
  });

  it('with the bold-colour option off, bold red on red is drawn red on red: nothing is copied, one refusal', async () => {
    const ctx = setup({ selection: async () => 'hello' });
    (ctx.terminal.options as { drawBoldTextInBrightColors?: boolean }).drawBoldTextInBrightColors = false;
    (ctx.terminal.buffer as { active: unknown }).active = bufferOf(['hello world foo bar'], { 1: 'boldRedOnRed', 2: 'boldRedOnRed' });
    drag(ctx);
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    expect(ctx.events).toEqual(['arm', 'refused:hidden-text']);
  });

  it("judges colours with the terminal's own theme: #101010 text hides on #101010 and shows on #303030", async () => {
    const hidden = setup({ selection: async () => 'hello' });
    (hidden.terminal.buffer as { active: unknown }).active = bufferOf(['hello world foo bar'], { 1: 'rgb101010' });
    drag(hidden);
    await expect(clipboard.write.mock.results[0].value).rejects.toThrow();
    expect(hidden.events).toEqual(['arm', 'refused:hidden-text']);

    const shown = setup({ selection: async () => 'hello' });
    // #101010 on #303030 is a contrast of 1.44; on #202020 (1.17) it would be hidden too.
    (shown.terminal.options as { theme?: object }).theme = { foreground: '#e0e0e0', background: '#303030' };
    (shown.terminal.buffer as { active: unknown }).active = bufferOf(['hello world foo bar'], { 1: 'rgb101010' });
    drag(shown);
    await vi.waitFor(() => expect(shown.events).toEqual(['arm', 'copied']));
  });

  it('with no rendered screen to measure, nothing is copied', () => {
    const ctx = setup({ screenBox: null });
    drag(ctx);
    expect(writes()).toBe(0);
    expect(ctx.events).toEqual(['arm']);
  });
});

describe('structure: the clipboard paths stay in the named helpers', () => {
  const root = path.resolve(__dirname, '../../..');
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const sourceFiles = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(rel);
      return /\.(ts|tsx)$/.test(entry.name) ? [rel] : [];
    });
  const RAW_WRITE = /navigator\.clipboard|execCommand\(|ClipboardItem|\.writeText\(/;

  it('use-terminal.ts holds no clipboard write and no addon of its own: it calls attachTerminalClipboard', () => {
    const hook = read('src/hooks/use-terminal.ts');
    expect(hook).not.toMatch(RAW_WRITE);
    expect(hook).not.toMatch(/copyToClipboard|copyPendingText|ClipboardAddon|addEventListener\('mouse(down|up)'/);
    expect(hook.match(/attachTerminalClipboard\(/g)).toHaveLength(1);
  });

  it('the copy-refused notice writes nothing; use-terminal.ts hands it toast.error and COPY_TOAST_ID', () => {
    const notice = read('src/lib/terminal-copy-refused.ts');
    expect(notice).not.toMatch(RAW_WRITE);
    expect(notice).not.toMatch(/copyToClipboard|copyPendingText/);
    expect(notice).toMatch(/notice\.t\('copySelectionMismatch'\)/);
    expect(read('src/hooks/use-terminal.ts')).toMatch(
      /onCopyRefused: \(check\) =>\s+notifyCopyRefused\(check, \{\s+t: \(key\) => callbacksRef\.current\.t\(key\),\s+toastError: \(message, options\) => toast\.error\(message, options\),\s+toastId: COPY_TOAST_ID,/,
    );
  });

  it('the program clipboard dialog writes only through copyToClipboard, after the store confirms', () => {
    const dialog = read('src/components/features/workspace/program-clipboard-dialog.tsx');
    expect(dialog).not.toMatch(RAW_WRITE);
    expect(dialog).not.toMatch(/copyPendingText/);
    expect(dialog.match(/copyToClipboard\(/g)).toHaveLength(1);
    expect(dialog.indexOf('.confirm(shownText)')).toBeGreaterThan(-1);
    expect(dialog.indexOf('.confirm(shownText)')).toBeLessThan(dialog.indexOf('copyToClipboard('));
  });

  it('the wiring writes only through copyPendingText, and loads the addon with the policy provider', () => {
    const wiring = read('src/lib/terminal-clipboard-wiring.ts');
    expect(wiring).not.toMatch(RAW_WRITE);
    expect(wiring).not.toMatch(/copyToClipboard/);
    expect(wiring.match(/copyPendingText\(/g)).toHaveLength(1);
    expect(wiring).toContain('new ClipboardAddon(undefined, createProgramClipboardProvider(deps))');
  });

  it('no other source file constructs the clipboard addon', () => {
    const owners = sourceFiles('src').filter((file) => /new ClipboardAddon\(/.test(read(file)));
    expect(owners).toEqual([path.join('src', 'lib', 'terminal-clipboard-wiring.ts')]);
  });
});
