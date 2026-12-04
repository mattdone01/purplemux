import type { ITheme } from '@xterm/xterm';

/**
 * Whether a rendered cell shows its character: copy verifies that the selection is visible.
 *
 * A cell shows nothing when it is concealed (SGR 8), or when the colour xterm.js draws its character in equals the
 * colour it draws its background in. The colours are resolved the way the DOM renderer does (purplemux loads no
 * other renderer):
 *
 *  - an inverse cell swaps the two colours, and a default colour then takes the other one from the theme;
 *  - with drawBoldTextInBrightColors, a bold foreground of palette entry 0-7 is drawn as entry 8-15;
 *  - palette 0-15 come from the theme, 16-255 from theme.extendedAnsi or else the xterm 256-colour palette;
 *  - a theme that names no colour falls back to xterm.js's own defaults.
 *
 * Colours are compared exactly, as #rrggbb. Near-equal colours are not judged here. Dim (half opacity over the
 * background) keeps equal colours equal and different colours different, so it needs no rule. A theme with
 * minimumContrastRatio above 1 would draw same-colour text visibly; purplemux sets none, and such a cell is then
 * refused on the safe side. The snapshot reads the cells under tmux's selection highlight: 31;41 cells are refused only
 * where the screen shows them un-highlighted; SGR 8 holds under the highlight.
 *
 * A visible cell can also hold code points that draw nothing (a zero-width space, a Unicode tag character, a
 * bidirectional control): xterm.js keeps a zero-width code point in the cell before it. Such a cell is hidden text
 * too, except one variation selector then one ZWJ in a cell whose first code point is pictographic, and a keycap.
 */

/** The cell style fields of an xterm.js IBufferCell. The flags are numbers: 0 is off. */
export interface ICellStyleLike {
  isInvisible(): number | boolean;
  isInverse(): number | boolean;
  isBold(): number | boolean;
  getFgColorMode(): number;
  getFgColor(): number;
  getBgColorMode(): number;
  getBgColor(): number;
}

/** What the renderer draws with: the terminal's theme and its bold-colour option. */
export interface ICellRender {
  theme: ITheme;
  drawBoldTextInBrightColors: boolean;
}

/** xterm.js's colour modes (IBufferCell.getFgColorMode / getBgColorMode). */
export const COLOR_MODE = {
  DEFAULT: 0,
  P16: 0x1000000,
  P256: 0x2000000,
  RGB: 0x3000000,
} as const;

/** xterm.js 6's colours for a theme that names none. */
const XTERM_FOREGROUND = '#ffffff';
const XTERM_BACKGROUND = '#000000';
const XTERM_ANSI = [
  '#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec',
];
const THEME_ANSI = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;
const CUBE_STEPS = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];

const hex2 = (value: number): string => value.toString(16).padStart(2, '0');
const rgbHex = (r: number, g: number, b: number): string => `#${hex2(r)}${hex2(g)}${hex2(b)}`;

/** One spelling per colour: #rgb and #rrggbb in lower case; any other CSS colour as written, in lower case. */
const normalized = (color: string): string => {
  const text = color.trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(text);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : text;
};

/** Entry [index] of the 256-colour palette, as the renderer draws it. */
const paletteColor = (index: number, theme: ITheme): string => {
  if (index < 16) return normalized(theme[THEME_ANSI[index]] ?? XTERM_ANSI[index]);
  const extended = theme.extendedAnsi?.[index - 16];
  if (extended) return normalized(extended);
  if (index < 232) {
    const cube = index - 16;
    return rgbHex(CUBE_STEPS[Math.floor(cube / 36) % 6], CUBE_STEPS[Math.floor(cube / 6) % 6], CUBE_STEPS[cube % 6]);
  }
  const gray = 8 + (index - 232) * 10;
  return rgbHex(gray, gray, gray);
};

const colorOf = (mode: number, value: number, theme: ITheme, fallback: string): string => {
  if (mode === COLOR_MODE.P16 || mode === COLOR_MODE.P256) return paletteColor(value, theme);
  if (mode === COLOR_MODE.RGB) return rgbHex((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
  return fallback;
};

/** The two colours the renderer draws a cell in, as #rrggbb. */
export const resolveCellColors = (cell: ICellStyleLike, render: ICellRender): { fg: string; bg: string } => {
  const { theme } = render;
  const foreground = normalized(theme.foreground ?? XTERM_FOREGROUND);
  const background = normalized(theme.background ?? XTERM_BACKGROUND);
  const inverse = Boolean(cell.isInverse());
  let fgMode = cell.getFgColorMode();
  let fgValue = cell.getFgColor();
  let bgMode = cell.getBgColorMode();
  let bgValue = cell.getBgColor();
  if (inverse) [fgMode, fgValue, bgMode, bgValue] = [bgMode, bgValue, fgMode, fgValue];
  const brightened =
    render.drawBoldTextInBrightColors &&
    Boolean(cell.isBold()) &&
    (fgMode === COLOR_MODE.P16 || fgMode === COLOR_MODE.P256) &&
    fgValue < 8;
  return {
    fg: colorOf(fgMode, brightened ? fgValue + 8 : fgValue, theme, inverse ? background : foreground),
    bg: colorOf(bgMode, bgValue, theme, inverse ? foreground : background),
  };
};

/** True when the cell's character cannot be seen: concealed, or drawn in its background colour. */
export const isHiddenCell = (cell: ICellStyleLike, render: ICellRender): boolean => {
  if (cell.isInvisible()) return true;
  const { fg, bg } = resolveCellColors(cell, render);
  return fg === bg;
};

const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
/** In an emoji cell, the code points that draw nothing may be one variation selector, then one ZWJ. */
const EMOJI_TAIL = /^[\uFE0E\uFE0F]?\u200D?$/u;
const KEYCAP = /^[0-9#*]\uFE0F\u20E3$/u;

/** True when the cell's text holds a code point that draws nothing (Default_Ignorable_Code_Point), outside an emoji. */
export const holdsInvisibleCodePoint = (chars: string): boolean => {
  if (KEYCAP.test(chars)) return false;
  const points = [...chars];
  const emoji = points.length > 0 && PICTOGRAPHIC.test(points[0]);
  const ignorable = points.filter((point) => DEFAULT_IGNORABLE.test(point)).join('');
  return emoji ? !EMOJI_TAIL.test(ignorable) : ignorable !== '';
};
