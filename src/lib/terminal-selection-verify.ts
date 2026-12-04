import {
  blanksAsSpaces,
  holdsInvisibleCodePoint,
  holdsUnmappedBlank,
  isHiddenCell,
  type ICellRender,
  type ICellStyleLike,
} from '@/lib/terminal-cell-visibility';

/**
 * Copy verifies the selection: the text that a drag copies must be the text the user saw.
 *
 * The server answers a drag copy with the text of a tmux paste buffer (src/lib/terminal-selection.ts).
 * The client accepts that text only if it can read the same text from the rows it rendered, between
 * the cell where the drag started and the cell where it ended. Nothing in the reply decides the
 * check: the screen snapshot and the two pointer cells do.
 *
 * tmux's copy rule, measured on tmux 3.6 with emacs mode keys (src/config/tmux.conf pins them):
 *
 *  R1 The selection is [first cell, last cell) in reading order, whichever way the drag went: the
 *     cell under the pointer at the end is not part of it.
 *  R2 A start on the right half of a wide character starts at the next character.
 *  R3 A cell that was never written reads as a space.
 *  R4 A wide character is one character of text and two cells.
 *  R5 A newline before the end of a row: only when every cell left on that row is blank (tmux drops
 *     trailing spaces).
 *  R6 At the end of a row: a newline (a line that ended at the edge) or no newline (a wrapped line,
 *     whose trailing blanks are then part of the text). The rows look the same either way, so both pass.
 *  R7 A tab stands for the blank cells up to the next tab stop (every 8 columns) or the row end.
 *  R8 The text ends at the selection end, or earlier with only blank cells left out. It may end one
 *     cell later when the end cell is the right half of a wide character, or inside a tab that spans
 *     the end cell.
 *
 * What the user saw is also what was visible: a non-blank character on a concealed cell, or on a cell
 * drawn with a contrast to its background under 1.2 (a dim cell as the renderer blends it), refuses the copy,
 * and so does a cell that holds a code point that draws nothing, outside an emoji
 * (src/lib/terminal-cell-visibility.ts). A blank that is not an ASCII space draws as a space, but a shell
 * splits no word at it: a cell of exactly U+00A0, U+2000-U+200A, U+202F, U+205F, U+2800 or U+3000 copies
 * as ASCII spaces, one per cell it fills; any other cell that holds such a blank refuses the copy.
 * The check reads tmux's text as it is; the blanks change only in the text that is copied.
 *
 * Row ends stay R6: xterm.js's wrap flag (IBufferLine.isWrapped) misses rows that tmux wraps in copy
 * mode after a scroll, in a split pane and before a wide character that does not fit, so it cannot
 * tell a newline from a join.
 */

/**
 * One rendered cell: its text ('' if never written), its width (0 = the right half of a wide character),
 * and whether its character is hidden (concealed, or drawn in its background colour).
 */
export interface IScreenCell {
  chars: string;
  width: number;
  hidden?: boolean;
}

/** The rows the client showed when the drag ended. */
export interface IScreenSnapshot {
  cols: number;
  rows: IScreenCell[][];
}

/** A cell on the screen, 0-based. */
export interface ICellPoint {
  col: number;
  row: number;
}

export const SELECTION_TAB_WIDTH = 8;

/** Why a reply was refused. For the log only: the user sees one sentence. */
export type TSelectionMismatch =
  | 'char'
  | 'newline-before-row-end'
  | 'tab'
  | 'past-screen'
  | 'end-after-selection'
  | 'text-left-out'
  | 'hidden-text';

export type TSelectionCheck =
  | { ok: true }
  | {
      ok: false;
      reason: TSelectionMismatch;
      /** Where the check stopped: the screen cell, and how many reply characters matched. */
      at: ICellPoint;
      matchedChars: number;
      replyChars: number;
      selection: { from: ICellPoint; to: ICellPoint };
    };

const EMPTY_CELL: IScreenCell = { chars: '', width: 1, hidden: false };

const isBlank = (cell: IScreenCell): boolean => cell.chars === '' || cell.chars === ' ';

const cellAt = (screen: IScreenSnapshot, row: number, col: number): IScreenCell =>
  screen.rows[row]?.[col] ?? EMPTY_CELL;

const linear = (screen: IScreenSnapshot, point: ICellPoint): number => point.row * screen.cols + point.col;

const pointOf = (screen: IScreenSnapshot, index: number): ICellPoint => ({
  row: Math.floor(index / screen.cols),
  col: index % screen.cols,
});

/** True when every cell in [from, to) (reading order, across rows) is blank. */
const blankBetween = (screen: IScreenSnapshot, from: number, to: number): boolean => {
  for (let index = from; index < to; index += 1) {
    const { row, col } = pointOf(screen, index);
    if (!isBlank(cellAt(screen, row, col))) return false;
  }
  return true;
};

/**
 * Checks that [reply] is the text tmux copies for a drag from [press] to [release] over [screen].
 * An empty reply passes: it copies nothing.
 */
export const verifySelectionText = (
  screen: IScreenSnapshot,
  press: ICellPoint,
  release: ICellPoint,
  reply: string,
): TSelectionCheck => {
  if (reply === '') return { ok: true };
  const { cols } = screen;
  const [from, to] = linear(screen, press) <= linear(screen, release) ? [press, release] : [release, press];

  let row = from.row;
  let col = from.col;
  if (cellAt(screen, row, col).width === 0) col += 1; // R2
  let i = 0;
  let tabSpan: [number, number] | null = null;

  const fail = (reason: TSelectionMismatch): TSelectionCheck => ({
    ok: false,
    reason,
    at: { row, col },
    matchedChars: i,
    replyChars: reply.length,
    selection: { from, to },
  });

  while (i < reply.length) {
    tabSpan = null;
    if (row >= screen.rows.length) return fail('past-screen');
    if (col >= cols) {
      // R6: the row is used up; a newline or a join, as the reply says.
      if (reply[i] === '\n') i += 1;
      row += 1;
      col = 0;
      continue;
    }
    const ch = reply[i];
    if (ch === '\n') {
      // R5
      if (!blankBetween(screen, linear(screen, { row, col }), (row + 1) * cols)) return fail('newline-before-row-end');
      i += 1;
      row += 1;
      col = 0;
      continue;
    }
    if (ch === '\t') {
      // R7
      const stop = Math.min(cols, (Math.floor(col / SELECTION_TAB_WIDTH) + 1) * SELECTION_TAB_WIDTH);
      if (!blankBetween(screen, linear(screen, { row, col }), row * cols + stop)) return fail('tab');
      tabSpan = [row * cols + col, row * cols + stop];
      i += 1;
      col = stop;
      continue;
    }
    const cell = cellAt(screen, row, col);
    // Before the width-0 skip: xterm.js gives a zero-width code point at a row start a cell of width 0.
    if (holdsInvisibleCodePoint(cell.chars) || holdsUnmappedBlank(cell.chars) || (cell.hidden && !isBlank(cell))) {
      return fail('hidden-text');
    }
    if (cell.width === 0) {
      col += 1;
      continue;
    }
    const text = cell.chars === '' ? ' ' : cell.chars; // R3
    if (!reply.startsWith(text, i)) return fail('char');
    i += text.length;
    col += Math.max(1, cell.width); // R4
  }

  // R8
  const end = row * cols + col;
  const last = linear(screen, to);
  if (tabSpan && tabSpan[0] < last && last <= tabSpan[1]) return { ok: true };
  if (end === last + 1 && cellAt(screen, to.row, to.col).width === 0) return { ok: true };
  if (end > last) return fail('end-after-selection');
  if (!blankBetween(screen, end, last)) return fail('text-left-out');
  return { ok: true };
};

/** The part of an xterm.js buffer that a snapshot reads. */
export interface IBufferLike {
  viewportY: number;
  getLine(
    y: number,
  ): { getCell(x: number): (ICellStyleLike & { getChars(): string; getWidth(): number }) | undefined } | undefined;
}

/** The rows on screen now, read from the active xterm.js buffer, drawn with [render]. */
export const snapshotScreen = (
  buffer: IBufferLike,
  cols: number,
  rows: number,
  render: ICellRender,
): IScreenSnapshot => {
  const out: IScreenCell[][] = [];
  for (let y = 0; y < rows; y += 1) {
    const line = buffer.getLine(buffer.viewportY + y);
    const cells: IScreenCell[] = [];
    for (let x = 0; x < cols; x += 1) {
      const cell = line?.getCell(x);
      cells.push(
        cell ? { chars: cell.getChars(), width: cell.getWidth(), hidden: isHiddenCell(cell, render) } : EMPTY_CELL,
      );
    }
    out.push(cells);
  }
  return { cols, rows: out };
};

/** The box of the xterm.js screen element, in client pixels. */
export interface IScreenBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The cell under the pointer, by xterm.js's own rule for the mouse reports that tmux receives
 * (`Math.ceil` of the offset over the cell size, kept inside the grid).
 */
export const cellAtPointer = (
  box: IScreenBox,
  cols: number,
  rows: number,
  clientX: number,
  clientY: number,
): ICellPoint => {
  const cellWidth = box.width / cols;
  const cellHeight = box.height / rows;
  const col = Math.min(Math.max(Math.ceil((clientX - box.left) / cellWidth), 1), cols) - 1;
  const row = Math.min(Math.max(Math.ceil((clientY - box.top) / cellHeight), 1), rows) - 1;
  return { col, row };
};

/**
 * The text to copy: [pending] (the server's reply) if it is the text of the selection on [screen], with each
 * blank that is not an ASCII space as the spaces the screen showed; else '' and one call of [onRefused] with
 * what the check measured.
 */
export const checkedSelectionText = async (
  pending: Promise<string>,
  screen: IScreenSnapshot,
  press: ICellPoint,
  release: ICellPoint,
  onRefused: (check: Extract<TSelectionCheck, { ok: false }>) => void,
): Promise<string> => {
  const reply = await pending;
  const check = verifySelectionText(screen, press, release, reply);
  if (check.ok) return blanksAsSpaces(reply);
  onRefused(check);
  return '';
};
