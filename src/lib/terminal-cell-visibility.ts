import type { ITheme } from '@xterm/xterm';

/**
 * Whether a rendered cell shows its character: copy verifies that the selection is visible.
 *
 * A cell shows nothing when it is concealed (SGR 8), or when the colour xterm.js draws its character in is too close
 * to the colour it draws its background in: a WCAG contrast ratio under HIDDEN_CONTRAST (1.2), computed as xterm.js 6
 * computes it (src/common/Color.ts, relativeLuminance2 and contrastRatio). The colours are resolved the way the DOM
 * renderer does (purplemux loads no other renderer):
 *
 *  - an inverse cell swaps the two colours, and a default colour then takes the other one from the theme;
 *  - with drawBoldTextInBrightColors, a bold foreground of palette entry 0-7 is drawn as entry 8-15;
 *  - palette 0-15 come from the theme, 16-255 from theme.extendedAnsi or else the xterm 256-colour palette;
 *  - a theme that names no colour falls back to xterm.js's own defaults;
 *  - a dim (SGR 2) foreground from the palette, or the default one, is drawn at half opacity over the cell background
 *    (DomRenderer.ts: `.xterm-dim` at :176-177, `.xterm-fg-N.xterm-dim` at :272, the inverse default at :277), which
 *    is the 50/50 blend; a truecolor foreground is an inline colour (DomRendererRowFactory.ts:437), which wins over
 *    the dim class, so it is drawn at full colour.
 *
 * 1.2 refuses text a reader can hardly see (every pair it adds in the purplemux themes is at most 1.19) and keeps
 * readable low-contrast output such as warning yellow on a light theme. Any threshold can be beaten one step above
 * it; above 1.2 the text is drawn readably, which is what this check promises. A colour that is not #rgb or #rrggbb
 * is compared exactly. A theme with minimumContrastRatio above 1 would draw low-contrast text visibly; purplemux sets
 * none, and such a cell is then refused on the safe side. The snapshot reads the cells under tmux's selection highlight: 31;41 cells are refused only
 * where the screen shows them un-highlighted. tmux keeps bold and dim under the highlight, so its exact pair (palette
 * 0 on palette 3) is judged plain; SGR 8 holds under the highlight.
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
  isDim(): number | boolean;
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

/** Under this WCAG contrast ratio, a cell's character is hidden text. */
export const HIDDEN_CONTRAST = 1.2;

const rgbOf = (color: string): [number, number, number] | null => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(color);
  return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : null;
};

/** xterm.js 6's relative luminance (Color.ts relativeLuminance2, WCAG 2.0). */
const luminance = ([r, g, b]: [number, number, number]): number => {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return channel(r) * 0.2126 + channel(g) * 0.7152 + channel(b) * 0.0722;
};

/** The WCAG contrast ratio of two #rrggbb colours (Color.ts contrastRatio); 1 when either is another CSS colour and they are equal. */
export const contrastRatio = (a: string, b: string): number => {
  const [x, y] = [rgbOf(a), rgbOf(b)];
  if (!x || !y) return a === b ? 1 : Infinity;
  const [l1, l2] = [luminance(x), luminance(y)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

/** [fg] at half opacity over [bg], as the browser composites it (sRGB). */
const halfOver = (fg: string, bg: string): string => {
  const [x, y] = [rgbOf(fg), rgbOf(bg)];
  if (!x || !y) return fg;
  return rgbHex(...(x.map((value, index) => Math.round((value + y[index]) / 2)) as [number, number, number]));
};

const colorOf = (mode: number, value: number, theme: ITheme, fallback: string): string => {
  if (mode === COLOR_MODE.P16 || mode === COLOR_MODE.P256) return paletteColor(value, theme);
  if (mode === COLOR_MODE.RGB) return rgbHex((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
  return fallback;
};

/** The two colours the renderer draws a cell in, as #rrggbb: a dim foreground already blended over the background. */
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
  const fg = colorOf(fgMode, brightened ? fgValue + 8 : fgValue, theme, inverse ? background : foreground);
  const bg = colorOf(bgMode, bgValue, theme, inverse ? foreground : background);
  const dimmed = Boolean(cell.isDim()) && fgMode !== COLOR_MODE.RGB;
  return { fg: dimmed ? halfOver(fg, bg) : fg, bg };
};

/**
 * True for tmux's selection highlight: stored foreground palette 0 on stored background palette 3 (mode-style
 * `bg=yellow,fg=black`), whatever SGR 7 says, because tmux sends reverse as its own attribute. tmux keeps the cell's
 * bold and dim under it, so the pair is judged plain (review r1 F1, r2).
 */
const isHighlightPair = (cell: ICellStyleLike): boolean =>
  cell.getFgColorMode() === COLOR_MODE.P16 && cell.getFgColor() === 0
  && cell.getBgColorMode() === COLOR_MODE.P16 && cell.getBgColor() === 3;

/**
 * True when the cell's character cannot be seen: concealed, or drawn with too little contrast to its background. The
 * tmux highlight pair is judged as plain palette 0 on palette 3, with no bold colour and no dim: at least 2.39 in
 * every purplemux theme, so a highlighted cell copies. SGR 8 still refuses it.
 */
export const isHiddenCell = (cell: ICellStyleLike, render: ICellRender): boolean => {
  if (cell.isInvisible()) return true;
  const { fg, bg } = isHighlightPair(cell)
    ? { fg: paletteColor(0, render.theme), bg: paletteColor(3, render.theme) }
    : resolveCellColors(cell, render);
  return contrastRatio(fg, bg) < HIDDEN_CONTRAST;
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

/**
 * Blanks that are not an ASCII space (S11c-blanks). Each draws like a space, but a shell splits no word at it: pasted,
 * "hi<U+00A0>#; cmd" runs cmd although the screen shows a comment. A cell of exactly one of these copies as ASCII
 * spaces, one per cell it fills (U+3000 is wide: two). Any other cell that holds a blank (a White_Space character other
 * than space, tab and newline, or U+2800) is refused: U+1680 (many fonts draw it as a dash), the line and paragraph
 * separators U+2028 and U+2029, a blank with a combining mark, and a blank that a later Unicode adds.
 */
const MAPPED_BLANKS = '\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u2800\\u3000';
const MAPPED_BLANK = new RegExp(`[${MAPPED_BLANKS}]`, 'gu');
const ONE_MAPPED_BLANK = new RegExp(`^[${MAPPED_BLANKS}]$`, 'u');
const BLANK = /\u2800|(?![\u0020\t\n])\p{White_Space}/u;
const WIDE_BLANK = '\u3000';

/** True when the cell's text holds a blank that is not an ASCII space and is not exactly one blank copy maps. */
export const holdsUnmappedBlank = (chars: string): boolean => BLANK.test(chars) && !ONE_MAPPED_BLANK.test(chars);

/** [text] with each mapped blank as ASCII spaces, one per cell the blank fills. */
export const blanksAsSpaces = (text: string): string =>
  text.replace(MAPPED_BLANK, (blank) => (blank === WIDE_BLANK ? '  ' : ' '));
