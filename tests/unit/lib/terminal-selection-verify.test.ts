import { describe, expect, it, vi } from 'vitest';
import {
  cellAtPointer,
  checkedSelectionText,
  snapshotScreen,
  verifySelectionText,
  type ICellPoint,
  type IScreenCell,
  type IScreenSnapshot,
} from '@/lib/terminal-selection-verify';

// Copy verifies the selection. Each "copies" case below is a real drag on tmux 3.6 with
// src/config/tmux.conf, driven by SGR mouse input in a pty: the rows the client showed, the press
// and release cells, and the text tmux put in the pmuxsel buffer.

const isWide = (cp: number): boolean =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xff00 && cp <= 0xff60);

/** Rows as xterm.js keeps them: a wide character is a cell of width 2 and a right half of width 0. */
const screenOf = (cols: number, rows: string[]): IScreenSnapshot => ({
  cols,
  rows: rows.map((text) => {
    const cells: IScreenCell[] = [];
    for (const ch of text) {
      if (ch === '\t') {
        const stop = Math.min(cols, (Math.floor(cells.length / 8) + 1) * 8);
        while (cells.length < stop) cells.push({ chars: '', width: 1 });
        continue;
      }
      if (isWide(ch.codePointAt(0)!)) {
        cells.push({ chars: ch, width: 2 }, { chars: '', width: 0 });
      } else {
        cells.push({ chars: ch, width: 1 });
      }
    }
    while (cells.length < cols) cells.push({ chars: '', width: 1 });
    return cells.slice(0, cols);
  }),
});

const at = (col: number, row: number): ICellPoint => ({ col, row });

interface ICase {
  rows: string[];
  press: ICellPoint;
  release: ICellPoint;
  reply: string;
}

const C = 20;
const blank = ['', '', '', '', ''];

const measured: Record<string, ICase> = {
  'a normal drag': { rows: ['hello world foo bar', ...blank], press: at(2, 0), release: at(10, 0), reply: 'llo worl' },
  'a drag from right to left': { rows: ['hello world foo bar', ...blank], press: at(10, 0), release: at(2, 0), reply: 'llo worl' },
  'three rows': {
    rows: ['alpha beta', 'gamma delta', 'epsilon zeta', '', '', ''],
    press: at(3, 0),
    release: at(5, 2),
    reply: 'ha beta\ngamma delta\nepsil',
  },
  'a wrapped line': {
    rows: ['abcdefghijklmnopqrst', 'uvwxyz0123456789ABCD', 'EFGHIJKLMN', '', '', ''],
    press: at(5, 0),
    release: at(8, 2),
    reply: 'fghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL',
  },
  'a line wrapped at a space': {
    rows: ['aaaa bbbb cccc dddd ', 'eeee ffff', '', '', '', ''],
    press: at(10, 0),
    release: at(4, 1),
    reply: 'cccc dddd eeee',
  },
  'wide characters, from the right half of one': {
    rows: ['가나다 abc def', ...blank],
    press: at(1, 0),
    release: at(9, 0),
    reply: '나다 ab',
  },
  'wide characters, to the right half of one': {
    rows: ['가나다 abc def', ...blank],
    press: at(0, 0),
    release: at(3, 0),
    reply: '가나',
  },
  'past the end of the text': { rows: ['short', 'next line', '', '', '', ''], press: at(0, 0), release: at(15, 0), reply: 'short' },
  'to the start of the next row': { rows: ['first', 'second', '', '', '', ''], press: at(0, 0), release: at(0, 1), reply: 'first\n' },
  'over blank rows': { rows: ['top', '', '', 'bottom', '', ''], press: at(0, 0), release: at(3, 2), reply: 'top\n\n' },
  tabs: { rows: ['a\tb\tc', ...blank], press: at(0, 0), release: at(12, 0), reply: 'a\tb\t' },
  'in the scrollback (copy mode scrolled up)': {
    rows: ['27', '28', '29', '30', '31', '32'],
    press: at(0, 1),
    release: at(2, 3),
    reply: '28\n29\n30',
  },
};

describe('verifySelectionText: what tmux copies passes', () => {
  for (const [name, c] of Object.entries(measured)) {
    it(name, () => {
      expect(verifySelectionText(screenOf(C, c.rows), c.press, c.release, c.reply)).toEqual({ ok: true });
    });
  }

  it('an empty reply passes: it copies nothing', () => {
    expect(verifySelectionText(screenOf(C, ['x']), at(0, 0), at(1, 0), '')).toEqual({ ok: true });
  });
});

describe('verifySelectionText: a text that is not the selection is refused', () => {
  const normal = measured['a normal drag'];
  const check = (c: ICase, reply: string) => verifySelectionText(screenOf(C, c.rows), c.press, c.release, reply);

  it('a different text', () => {
    expect(check(normal, 'other text')).toMatchObject({ ok: false, reason: 'char', matchedChars: 0 });
  });

  it('the same text with a newline added at the end', () => {
    const c = measured['past the end of the text'];
    expect(check({ ...c, release: at(5, 0) }, 'short\n')).toMatchObject({ ok: false, reason: 'end-after-selection' });
  });

  it('a newline in the middle of a row', () => {
    expect(check(normal, 'llo\nworl')).toMatchObject({ ok: false, reason: 'newline-before-row-end' });
  });

  it('text cut short', () => {
    expect(check(normal, 'llo w')).toMatchObject({ ok: false, reason: 'text-left-out' });
  });

  it('text that starts a cell early', () => {
    expect(check(normal, 'ello worl')).toMatchObject({ ok: false, reason: 'char' });
  });

  it('text that takes the cell under the pointer (vi keys, which tmux.conf does not use)', () => {
    expect(check(normal, 'llo world')).toMatchObject({ ok: false, reason: 'end-after-selection' });
  });

  it('a join of two rows that are not one line', () => {
    const c = measured['three rows'];
    expect(check(c, 'ha betagamma delta\nepsil')).toMatchObject({ ok: false, reason: 'char' });
  });

  it('a tab where the screen has text', () => {
    expect(check(normal, 'llo\tworl')).toMatchObject({ ok: false, reason: 'tab' });
  });

  it('text longer than the screen', () => {
    const c: ICase = { rows: ['ab', 'cd'], press: at(0, 0), release: at(2, 1), reply: 'ab\ncd\nef' };
    expect(check(c, c.reply)).toMatchObject({ ok: false, reason: 'past-screen' });
  });

  it('a drag that scrolled the view past its start (tmux, measured): the start left the screen', () => {
    const c: ICase = {
      rows: ['32', '33', '34', '35', '36', '37'],
      press: at(0, 2),
      release: at(1, 5),
      reply: '29\n30\n31\n32\n33\n34\n35\n36\n3',
    };
    expect(check(c, c.reply)).toMatchObject({ ok: false, reason: 'char', at: { row: 2, col: 0 } });
  });

  it('the refusal says what it measured, with no text from the reply', () => {
    const result = check(normal, 'llo wXrl');
    expect(result).toEqual({
      ok: false,
      reason: 'char',
      at: { row: 0, col: 7 },
      matchedChars: 5,
      replyChars: 8,
      selection: { from: at(2, 0), to: at(10, 0) },
    });
  });
});

describe('checkedSelectionText', () => {
  const c = measured['a normal drag'];
  const screen = screenOf(C, c.rows);

  it('passes the reply on when it is the selection', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve('llo worl'), screen, c.press, c.release, onRefused)).toBe('llo worl');
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('turns a reply that is not the selection into no text, with one refusal', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve('some other text'), screen, c.press, c.release, onRefused)).toBe('');
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused.mock.calls[0][0]).toMatchObject({ ok: false, reason: 'char' });
  });

  it('an empty reply is no text and no refusal', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve(''), screen, c.press, c.release, onRefused)).toBe('');
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe('cellAtPointer (the cell xterm.js reports to tmux)', () => {
  // 20 columns of 10 px, 6 rows of 20 px, the screen at (10, 20).
  const box = { left: 10, top: 20, width: 200, height: 120 };

  it('maps a pointer to its cell the way xterm.js does', () => {
    expect(cellAtPointer(box, 20, 6, 15, 25)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 20, 40)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 20.5, 40.5)).toEqual(at(1, 1));
    expect(cellAtPointer(box, 20, 6, 119, 79)).toEqual(at(10, 2));
  });

  it('keeps the cell inside the grid', () => {
    expect(cellAtPointer(box, 20, 6, -50, -50)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 900, 900)).toEqual(at(19, 5));
  });
});

describe('snapshotScreen', () => {
  it('reads the rows on screen from the viewport, with each cell and its width', () => {
    const lines: Record<number, IScreenCell[]> = {
      7: [{ chars: 'a', width: 1 }, { chars: '가', width: 2 }, { chars: '', width: 0 }],
      8: [{ chars: 'z', width: 1 }],
    };
    const buffer = {
      viewportY: 7,
      getLine: (y: number) =>
        lines[y]
          ? { getCell: (x: number) => (lines[y][x] ? { getChars: () => lines[y][x].chars, getWidth: () => lines[y][x].width } : undefined) }
          : undefined,
    };
    expect(snapshotScreen(buffer, 3, 3)).toEqual({
      cols: 3,
      rows: [
        [{ chars: 'a', width: 1 }, { chars: '가', width: 2 }, { chars: '', width: 0 }],
        [{ chars: 'z', width: 1 }, { chars: '', width: 1 }, { chars: '', width: 1 }],
        [{ chars: '', width: 1 }, { chars: '', width: 1 }, { chars: '', width: 1 }],
      ],
    });
  });
});
