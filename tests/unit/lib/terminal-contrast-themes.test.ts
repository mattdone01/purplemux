import { describe, expect, it } from 'vitest';
import { COLOR_MODE, isHiddenCell, type ICellRender, type ICellStyleLike } from '@/lib/terminal-cell-visibility';
import { TERMINAL_THEMES } from '@/lib/terminal-themes';

// Copy refuses a cell whose contrast is under HIDDEN_CONTRAST (1.2). This table is what that refuses in each theme
// for text on the default background, plain and dim (SGR 2), measured when the threshold was set. A theme change
// that moves a colour across 1.2 changes a row here, so it is a decision, never a side effect.
const HIDDEN_ON_BACKGROUND: Record<string, { plain: string[]; dim: string[] }> = {
  snazzy: { plain: [], dim: ['black'] },
  dracula: { plain: ['black'], dim: ['black'] },
  'one-dark': { plain: ['black'], dim: ['black'] },
  'tokyo-night': { plain: ['black'], dim: ['black'] },
  nord: { plain: [], dim: ['black'] },
  'catppuccin-mocha': { plain: [], dim: [] },
  'catppuccin-latte': { plain: [], dim: [] },
  'github-light': { plain: [], dim: [] },
  'one-light': { plain: [], dim: ['brightWhite'] },
  'solarized-light': { plain: ['white', 'brightWhite'], dim: ['white', 'brightWhite'] },
  'tokyo-night-light': { plain: ['black'], dim: ['black'] },
  'nord-light': { plain: ['white', 'brightWhite'], dim: ['yellow', 'white', 'brightYellow', 'brightWhite'] },
};

const SLOTS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];

const cell = (fgMode: number, fg: number, bgMode: number, bg: number, dim: boolean): ICellStyleLike => ({
  isInvisible: () => 0,
  isInverse: () => 0,
  isBold: () => 0,
  isDim: () => (dim ? 1 : 0),
  getFgColorMode: () => fgMode,
  getFgColor: () => fg,
  getBgColorMode: () => bgMode,
  getBgColor: () => bg,
});

describe('the contrast threshold in every purplemux theme', () => {
  it('the table names every theme', () => {
    expect(Object.keys(HIDDEN_ON_BACKGROUND).sort()).toEqual(TERMINAL_THEMES.map((theme) => theme.id).sort());
  });

  it.each(TERMINAL_THEMES.map((theme) => [theme.id, theme] as const))('%s', (id, theme) => {
    const render: ICellRender = { theme: theme.colors, drawBoldTextInBrightColors: true };
    const hidden = (dim: boolean) =>
      SLOTS.filter((_, index) => isHiddenCell(cell(COLOR_MODE.P16, index, COLOR_MODE.DEFAULT, -1, dim), render));
    expect({ plain: hidden(false), dim: hidden(true) }).toEqual(HIDDEN_ON_BACKGROUND[id]);
    // The default foreground, plain and dim, always copies.
    expect(isHiddenCell(cell(COLOR_MODE.DEFAULT, -1, COLOR_MODE.DEFAULT, -1, false), render)).toBe(false);
    expect(isHiddenCell(cell(COLOR_MODE.DEFAULT, -1, COLOR_MODE.DEFAULT, -1, true), render)).toBe(false);
  });
});

// tmux draws its selection black on yellow (mode-style, palette 0 on palette 3) and keeps the cell's bold and dim.
// tmux sends reverse as its own SGR 7 over the stored pair. That exact stored pair is judged plain (review r1 F1, r2): at least 2.39 in every theme, so a highlighted cell always copies.
const styled = (style: { fg: number; bg: number; bold?: boolean; dim?: boolean; inverse?: boolean; invisible?: boolean }): ICellStyleLike => ({
  ...cell(COLOR_MODE.P16, style.fg, COLOR_MODE.P16, style.bg, !!style.dim),
  isBold: () => (style.bold ? 1 : 0),
  isInverse: () => (style.inverse ? 1 : 0),
  isInvisible: () => (style.invisible ? 1 : 0),
});

const HIGHLIGHT_CELLS = {
  plain: { fg: 0, bg: 3 },
  bold: { fg: 0, bg: 3, bold: true },
  dim: { fg: 0, bg: 3, dim: true },
  'bold+dim': { fg: 0, bg: 3, bold: true, dim: true },
  inverse: { fg: 0, bg: 3, inverse: true },
  'inverse bold+dim': { fg: 0, bg: 3, inverse: true, bold: true, dim: true },
};

describe('the tmux highlight copies in every theme', () => {
  it.each(TERMINAL_THEMES.flatMap((theme) => Object.entries(HIGHLIGHT_CELLS).map(([form, style]) => [theme.id, form, theme, style] as const)))(
    '%s, %s',
    (_id, _form, theme, style) => {
      expect(isHiddenCell(styled(style), { theme: theme.colors, drawBoldTextInBrightColors: true })).toBe(false);
    },
  );

  it('still refuses a concealed cell (SGR 8) under the highlight', () => {
    for (const theme of TERMINAL_THEMES) {
      expect(isHiddenCell(styled({ fg: 0, bg: 3, invisible: true }), { theme: theme.colors, drawBoldTextInBrightColors: true })).toBe(true);
    }
  });

  it('reads the stored pair, not the swapped one: SGR 7 over it is still the highlight', () => {
    // Plain #000000 on #202020 is 1.2889; swapped and dimmed, #000000 is drawn #101010 on #202020, 1.1679.
    const render = { theme: { black: '#000000', yellow: '#202020' }, drawBoldTextInBrightColors: false };
    expect(isHiddenCell(styled({ fg: 0, bg: 3, inverse: true, dim: true }), render)).toBe(false);
    expect(isHiddenCell(styled({ fg: 3, bg: 0, inverse: true, dim: true }), render)).toBe(true);
  });

  it('pins the colour mode: truecolor 0 on truecolor 3 is not the highlight', () => {
    // #000000 on #000003 is 1.0004, refused; a check on the numbers alone would take it for palette 0 on palette 3.
    const render = { theme: TERMINAL_THEMES[0].colors, drawBoldTextInBrightColors: true };
    expect(isHiddenCell(cell(COLOR_MODE.RGB, 0x000000, COLOR_MODE.RGB, 0x000003, false), render)).toBe(true);
  });

  it('judges the same bold+dim colours with dim outside the highlight pair', () => {
    // github-light: bold+dim black (brightBlack #57606a, dimmed) on its yellow #9a6700 is 1.17. As palette 0 on
    // palette 3 it is the highlight and copies; on the same yellow given as truecolor it is refused.
    const render = { theme: TERMINAL_THEMES.find((theme) => theme.id === 'github-light')!.colors, drawBoldTextInBrightColors: true };
    const boldDim = { ...cell(COLOR_MODE.P16, 0, COLOR_MODE.RGB, 0x9a6700, true), isBold: () => 1 };
    expect(isHiddenCell(boldDim, render)).toBe(true);
    expect(isHiddenCell(styled({ fg: 0, bg: 3, bold: true, dim: true }), render)).toBe(false);
  });
});
