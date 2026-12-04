import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createSelectionTracker,
  selectionBufferOrder,
  SELECTION_BUFFER_PREFIX,
  type ISelectionBufferPort,
} from '@/lib/terminal-selection';
import {
  MSG_SELECTION_ARM,
  MSG_SELECTION_COPY,
  MSG_SELECTION_TEXT,
  decodeMessage,
  decodeSelectionText,
  encodeSelectionArm,
  encodeSelectionCopy,
  encodeSelectionText,
} from '@/lib/terminal-protocol';

// Clipboard writes need a user gesture: tmux keeps a mouse selection in a pmuxsel buffer, and the
// client takes it inside the mouse-up. These tests pin the server side of that exchange.

interface IFakeTmux {
  buffers: Map<string, string>;
  removed: string[];
  port: ISelectionBufferPort;
}

const fakeTmux = (initial: Record<string, string> = {}): IFakeTmux => {
  const buffers = new Map(Object.entries(initial));
  const removed: string[] = [];
  return {
    buffers,
    removed,
    port: {
      list: async () => [...buffers.keys()],
      read: async (name) => {
        const text = buffers.get(name);
        if (text === undefined) throw new Error(`no buffer ${name}`);
        return text;
      },
      remove: async (name) => {
        removed.push(name);
        buffers.delete(name);
      },
    },
  };
};

/** A clock that only moves when the tracker sleeps, so a timeout costs no real time. */
const fakeClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
};

describe('selectionBufferOrder', () => {
  it('reads the number of a pmuxsel buffer and nothing else', () => {
    expect(selectionBufferOrder('pmuxsel0')).toBe(0);
    expect(selectionBufferOrder('pmuxsel17')).toBe(17);
    expect(selectionBufferOrder('buffer3')).toBeNull();
    expect(selectionBufferOrder('pmuxsel')).toBeNull();
    expect(selectionBufferOrder('pmuxsel1x')).toBeNull();
    expect(selectionBufferOrder('xpmuxsel1')).toBeNull();
  });
});

describe('createSelectionTracker', () => {
  it('returns the buffer that the drag made after the arm, and deletes the selection buffers', async () => {
    const tmux = fakeTmux({ pmuxsel4: 'old selection', buffer9: 'a keyboard copy' });
    const tracker = createSelectionTracker(tmux.port, fakeClock());
    await tracker.arm();
    tmux.buffers.set('pmuxsel5', 'the dragged text');
    expect(await tracker.take()).toBe('the dragged text');
    expect(tmux.removed.sort()).toEqual(['pmuxsel4', 'pmuxsel5']);
    expect(tmux.buffers.has('buffer9')).toBe(true);
  });

  it('waits for tmux to finish the copy', async () => {
    const tmux = fakeTmux();
    let polls = 0;
    const port: ISelectionBufferPort = {
      ...tmux.port,
      list: async () => {
        polls += 1;
        if (polls === 4) tmux.buffers.set('pmuxsel0', 'late');
        return [...tmux.buffers.keys()];
      },
    };
    const tracker = createSelectionTracker(port, fakeClock());
    await tracker.arm();
    expect(await tracker.take()).toBe('late');
  });

  it('takes the newest when two new selections exist', async () => {
    const tmux = fakeTmux();
    const tracker = createSelectionTracker(tmux.port, fakeClock());
    await tracker.arm();
    tmux.buffers.set('pmuxsel9', 'first');
    tmux.buffers.set('pmuxsel10', 'second');
    expect(await tracker.take()).toBe('second');
  });

  it('never returns a selection that existed at the arm', async () => {
    const tmux = fakeTmux({ pmuxsel2: 'stale' });
    const tracker = createSelectionTracker(tmux.port, { ...fakeClock(), timeoutMs: 200, pollIntervalMs: 40 });
    await tracker.arm();
    expect(await tracker.take()).toBe('');
  });

  it('returns nothing without an arm, and an arm serves one take only', async () => {
    const tmux = fakeTmux();
    const tracker = createSelectionTracker(tmux.port, fakeClock());
    tmux.buffers.set('pmuxsel1', 'text');
    expect(await tracker.take()).toBe('');
    await tracker.arm();
    tmux.buffers.set('pmuxsel2', 'second');
    expect(await tracker.take()).toBe('second');
    tmux.buffers.set('pmuxsel3', 'third');
    expect(await tracker.take()).toBe('');
  });

  it('times out with nothing when the drag made no selection (a program owned the mouse)', async () => {
    const tmux = fakeTmux();
    const clock = fakeClock();
    const tracker = createSelectionTracker(tmux.port, { ...clock, timeoutMs: 1_200, pollIntervalMs: 40 });
    await tracker.arm();
    expect(await tracker.take()).toBe('');
    expect(clock.now()).toBeGreaterThanOrEqual(1_200);
  });

  it('a tmux failure is no text, never an error', async () => {
    const tracker = createSelectionTracker(
      {
        list: async () => { throw new Error('no server'); },
        read: async () => '',
        remove: async () => {},
      },
      { ...fakeClock(), timeoutMs: 80 },
    );
    await tracker.arm();
    expect(await tracker.take()).toBe('');

    const tmux = fakeTmux();
    const broken = createSelectionTracker({ ...tmux.port, read: async () => { throw new Error('gone'); } }, fakeClock());
    await broken.arm();
    tmux.buffers.set('pmuxsel1', 'x');
    expect(await broken.take()).toBe('');
  });
});

describe('the selection messages', () => {
  it('ARM is one byte', () => {
    expect([...new Uint8Array(encodeSelectionArm())]).toEqual([MSG_SELECTION_ARM]);
  });

  it('COPY carries a uint32 request id', () => {
    const { type, payload } = decodeMessage(encodeSelectionCopy(0xfffffffe));
    expect(type).toBe(MSG_SELECTION_COPY);
    expect(new DataView(payload.buffer, payload.byteOffset).getUint32(0)).toBe(0xfffffffe);
  });

  it('TEXT round-trips the id and UTF-8 text, empty included', () => {
    for (const text of ['', 'echo hi', '한글 ✓\nline 2']) {
      const frame = encodeSelectionText(7, text);
      const { type, payload } = decodeMessage(frame.buffer.slice(0) as ArrayBuffer);
      expect(type).toBe(MSG_SELECTION_TEXT);
      expect(decodeSelectionText(payload)).toEqual({ requestId: 7, text });
    }
  });

  it('a short TEXT payload is refused', () => {
    expect(decodeSelectionText(new Uint8Array([0, 1, 2]))).toBeNull();
  });
});

describe('tmux.conf', () => {
  const conf = readFileSync(path.join(process.cwd(), 'src', 'config', 'tmux.conf'), 'utf8');
  const lines = conf.split('\n').filter((line) => !line.trimStart().startsWith('#'));

  it('never sets the client clipboard and never takes a program OSC 52', () => {
    expect(lines.filter((line) => line.includes('set-clipboard'))).toEqual(['set -s set-clipboard off']);
  });

  it('copy verifies the selection: no position mark in copy mode, and emacs keys', () => {
    expect(lines).toContain("setw -g copy-mode-position-format ''");
    expect(lines).toContain('setw -g mode-keys emacs');
  });

  it('every mouse-drag copy names the selection buffer prefix', () => {
    const copies = lines.filter((line) => /send-keys -X copy-/.test(line));
    expect(copies.length).toBe(4);
    for (const line of copies) {
      expect(line).toMatch(new RegExp(`send-keys -X copy-selection-(and-cancel|no-clear) ${SELECTION_BUFFER_PREFIX}"`));
    }
  });
});
