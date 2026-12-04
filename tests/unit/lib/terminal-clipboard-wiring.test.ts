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

/** The part of xterm.js the addon and the drag listeners use; OSC 52 reaches the addon's handler. */
const fakeTerminal = (mouseTrackingMode = 'drag') => {
  let osc: ((data: string) => boolean | Promise<boolean>) | null = null;
  const terminal = {
    modes: { mouseTrackingMode },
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

const setup = (opts: { promptAllowed?: boolean; mouseTrackingMode?: string; selection?: () => Promise<string> } = {}) => {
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
    requestSelection: () => opts.selection ?? (async () => 'selected text'),
    onCopied: () => events.push('copied'),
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
    expect(await (await item.items['text/plain']).text()).toBe('selected text');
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
