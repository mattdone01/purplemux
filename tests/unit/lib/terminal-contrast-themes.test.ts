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
    // tmux draws its selection black on yellow (mode-style): a highlighted cell always copies.
    expect(isHiddenCell(cell(COLOR_MODE.P16, 0, COLOR_MODE.P16, 3, false), render)).toBe(false);
  });
});
