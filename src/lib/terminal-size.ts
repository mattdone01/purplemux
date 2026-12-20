export interface ITerminalSize {
  cols: number;
  rows: number;
}

export const DEFAULT_TERMINAL_COLS = 80;
export const DEFAULT_TERMINAL_ROWS = 24;
/** Below 20x6 an agent TUI cannot draw its composer frame; such sizes only come from hidden or collapsing containers. */
export const MIN_USABLE_COLS = 20;
export const MIN_USABLE_ROWS = 6;
export const MIN_COLLAPSED_AGENT_ROWS = 40;

export const isUsableTerminalSize = (cols: number, rows: number): boolean =>
  Number.isFinite(cols) && Number.isFinite(rows) && cols >= MIN_USABLE_COLS && rows >= MIN_USABLE_ROWS;

export const resolveAttachSize = (
  urlCols: number,
  urlRows: number,
  pending: ITerminalSize | null,
): ITerminalSize => ({
  cols: Number.isFinite(urlCols) && urlCols >= MIN_USABLE_COLS
    ? urlCols
    : (pending && pending.cols >= MIN_USABLE_COLS ? pending.cols : DEFAULT_TERMINAL_COLS),
  rows: Number.isFinite(urlRows) && urlRows >= MIN_USABLE_ROWS
    ? urlRows
    : (pending && pending.rows >= MIN_USABLE_ROWS ? pending.rows : DEFAULT_TERMINAL_ROWS),
});

export const resolveLiveResize = (cols: number, rows: number): ITerminalSize | null =>
  isUsableTerminalSize(cols, rows) ? { cols, rows } : null;

export const normalizeAgentTerminalSize = (
  cols: number,
  rows: number,
  collapsed: boolean,
  lastVisible: ITerminalSize | null,
): { size: ITerminalSize; nextLastVisible: ITerminalSize | null } => {
  if (!collapsed && isUsableTerminalSize(cols, rows)) {
    const size = { cols, rows };
    return { size, nextLastVisible: size };
  }
  const safeCols = Number.isFinite(cols) && cols >= MIN_USABLE_COLS
    ? cols
    : (lastVisible && lastVisible.cols >= MIN_USABLE_COLS ? lastVisible.cols : DEFAULT_TERMINAL_COLS);
  const safeRows = Math.max(
    Number.isFinite(rows) ? rows : 0,
    lastVisible && lastVisible.rows >= MIN_USABLE_ROWS ? lastVisible.rows : 0,
    MIN_COLLAPSED_AGENT_ROWS,
  );
  return { size: { cols: safeCols, rows: safeRows }, nextLastVisible: lastVisible };
};

export const capturedLineCount = (captured: string): number => {
  const parts = captured.split('\n');
  return captured.endsWith('\n') ? Math.max(0, parts.length - 1) : parts.length;
};

/** A tmux capture prints one line per pane row, so fewer than MIN_USABLE_ROWS lines indicates a collapsed window. */
export const isCollapsedPaneCapture = (captured: string | null): boolean =>
  captured !== null && capturedLineCount(captured) < MIN_USABLE_ROWS;
