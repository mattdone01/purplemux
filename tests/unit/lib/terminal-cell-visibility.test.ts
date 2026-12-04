import { describe, expect, it } from 'vitest';
import {
  blanksAsSpaces,
  COLOR_MODE,
  contrastRatio,
  HIDDEN_CONTRAST,
  holdsInvisibleCodePoint,
  holdsUnmappedBlank,
  isHiddenCell,
  resolveCellColors,
  type ICellRender,
  type ICellStyleLike,
} from '@/lib/terminal-cell-visibility';

// Copy verifies the selection, and the selection must be visible: a concealed cell, or a cell drawn in its own
// background colour, shows nothing. The colours below are invented.

const THEME = {
  foreground: '#E0E0E0',
  background: '#101010',
  black: '#000',
  red: '#aa0000',
  brightRed: '#ff5555',
  white: '#cccccc',
};
const RENDER: ICellRender = { theme: THEME, drawBoldTextInBrightColors: true };

interface IStyle {
  fg?: [number, number];
  bg?: [number, number];
  invisible?: boolean;
  inverse?: boolean;
  bold?: boolean;
  dim?: boolean;
}

const P16 = (index: number): [number, number] => [COLOR_MODE.P16, index];
const P256 = (index: number): [number, number] => [COLOR_MODE.P256, index];
const RGB = (hex: number): [number, number] => [COLOR_MODE.RGB, hex];

/** A cell as xterm.js reports it: flags as numbers (0 = off), as the real buffer does. */
const cell = (style: IStyle = {}): ICellStyleLike => {
  const [fgMode, fg] = style.fg ?? [COLOR_MODE.DEFAULT, -1];
  const [bgMode, bg] = style.bg ?? [COLOR_MODE.DEFAULT, -1];
  return {
    isInvisible: () => (style.invisible ? 1 : 0),
    isInverse: () => (style.inverse ? 1 : 0),
    isBold: () => (style.bold ? 1 : 0),
    isDim: () => (style.dim ? 1 : 0),
    getFgColorMode: () => fgMode,
    getFgColor: () => fg,
    getBgColorMode: () => bgMode,
    getBgColor: () => bg,
  };
};

describe('resolveCellColors', () => {
  it('reads the default colours from the theme', () => {
    expect(resolveCellColors(cell(), RENDER)).toEqual({ fg: '#e0e0e0', bg: '#101010' });
  });

  it('swaps the two colours of an inverse cell, defaults included', () => {
    expect(resolveCellColors(cell({ inverse: true }), RENDER)).toEqual({ fg: '#101010', bg: '#e0e0e0' });
    expect(resolveCellColors(cell({ inverse: true, fg: P16(1) }), RENDER)).toEqual({ fg: '#101010', bg: '#aa0000' });
  });

  it('draws a bold palette colour 0-7 in its bright colour when the option is on', () => {
    expect(resolveCellColors(cell({ bold: true, fg: P16(1) }), RENDER).fg).toBe('#ff5555');
    expect(resolveCellColors(cell({ bold: true, fg: P16(1) }), { ...RENDER, drawBoldTextInBrightColors: false }).fg).toBe(
      '#aa0000',
    );
    // The bright rule is for the foreground only.
    expect(resolveCellColors(cell({ bold: true, bg: P16(1) }), RENDER).bg).toBe('#aa0000');
    // It moves only entries 0-7: a bright entry stays itself, and a true colour is never moved.
    expect(resolveCellColors(cell({ bold: true, fg: P16(9) }), RENDER).fg).toBe('#ff5555');
    expect(isHiddenCell(cell({ bold: true, fg: RGB(0), bg: RGB(0) }), RENDER)).toBe(true);
  });

  it('reads 16-255 from the xterm palette, or from the theme when it names them', () => {
    expect(resolveCellColors(cell({ fg: P256(196) }), RENDER).fg).toBe('#ff0000');
    expect(resolveCellColors(cell({ fg: P256(16) }), RENDER).fg).toBe('#000000');
    expect(resolveCellColors(cell({ fg: P256(232) }), RENDER).fg).toBe('#080808');
    expect(resolveCellColors(cell({ fg: P256(255) }), RENDER).fg).toBe('#eeeeee');
    const extended = { ...RENDER, theme: { ...THEME, extendedAnsi: ['#123456'] } };
    expect(resolveCellColors(cell({ fg: P256(16) }), extended).fg).toBe('#123456');
  });

  it("falls back to xterm.js's own colours for a theme that names none", () => {
    expect(resolveCellColors(cell({ fg: P16(1) }), { theme: {}, drawBoldTextInBrightColors: true })).toEqual({
      fg: '#cc0000',
      bg: '#000000',
    });
    expect(resolveCellColors(cell(), { theme: {}, drawBoldTextInBrightColors: true }).fg).toBe('#ffffff');
  });

  it('writes a true colour as #rrggbb', () => {
    expect(resolveCellColors(cell({ fg: RGB(0x0a0b0c) }), RENDER).fg).toBe('#0a0b0c');
  });
});

describe('isHiddenCell', () => {
  it('is false for ordinary text in every colour form', () => {
    expect(isHiddenCell(cell(), RENDER)).toBe(false);
    expect(isHiddenCell(cell({ fg: P16(1) }), RENDER)).toBe(false);
    expect(isHiddenCell(cell({ fg: P16(1), bg: P16(7) }), RENDER)).toBe(false);
    expect(isHiddenCell(cell({ inverse: true }), RENDER)).toBe(false);
    expect(isHiddenCell(cell({ fg: RGB(0x00ff00) }), RENDER)).toBe(false);
  });

  it('is true for a concealed cell (SGR 8)', () => {
    expect(isHiddenCell(cell({ invisible: true }), RENDER)).toBe(true);
  });

  it('is true when the drawn foreground equals the drawn background, in any spelling of the colour', () => {
    expect(isHiddenCell(cell({ fg: P16(1), bg: P16(1) }), RENDER)).toBe(true);
    // A 256-colour index below 16 is the same palette entry as the 16-colour one.
    expect(isHiddenCell(cell({ fg: P256(1), bg: P16(1) }), RENDER)).toBe(true);
    // A true colour equal to the theme's background, on the default background.
    expect(isHiddenCell(cell({ fg: RGB(0x101010) }), RENDER)).toBe(true);
    // The theme writes black as #000; index 16 of the palette is #000000.
    expect(isHiddenCell(cell({ fg: P16(0), bg: P256(16) }), RENDER)).toBe(true);
    // A palette entry and the true colour it holds.
    expect(isHiddenCell(cell({ fg: P256(196), bg: RGB(0xff0000) }), RENDER)).toBe(true);
    // Inverse of a cell whose background is the theme's foreground: both sides read #e0e0e0.
    expect(isHiddenCell(cell({ inverse: true, bg: RGB(0xe0e0e0) }), RENDER)).toBe(true);
    // Inverse of a foreground equal to the theme's foreground is visible: #101010 on #e0e0e0.
    expect(isHiddenCell(cell({ inverse: true, fg: RGB(0xe0e0e0) }), RENDER)).toBe(false);
  });

  it('judges a bold cell by the colour xterm.js draws', () => {
    // Bold red on red is drawn bright red on red: visible.
    expect(isHiddenCell(cell({ bold: true, fg: P16(1), bg: P16(1) }), RENDER)).toBe(false);
    expect(
      isHiddenCell(cell({ bold: true, fg: P16(1), bg: P16(1) }), { ...RENDER, drawBoldTextInBrightColors: false }),
    ).toBe(true);
  });
});

describe('isHiddenCell: contrast under HIDDEN_CONTRAST', () => {
  it('is 1.2, the WCAG ratio xterm.js computes (Color.ts contrastRatio)', () => {
    expect(HIDDEN_CONTRAST).toBe(1.2);
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#101010', '#101010')).toBe(1);
  });

  it('refuses 1.19 and copies 1.21 (truecolor on the default background)', () => {
    expect(contrastRatio('#222222', '#101010')).toBeCloseTo(1.196, 3);
    expect(isHiddenCell(cell({ fg: RGB(0x222222) }), RENDER)).toBe(true);
    expect(contrastRatio('#232323', '#101010')).toBeCloseTo(1.211, 3);
    expect(isHiddenCell(cell({ fg: RGB(0x232323) }), RENDER)).toBe(false);
  });

  it('refuses one unit of difference', () => {
    expect(isHiddenCell(cell({ fg: RGB(0x000000), bg: RGB(0x000001) }), RENDER)).toBe(true);
  });

  it('judges a palette pair', () => {
    // Palette black #000000 on #101010 is 1.10; palette red #aa0000 on it is readable.
    expect(isHiddenCell(cell({ fg: P16(0) }), RENDER)).toBe(true);
    expect(isHiddenCell(cell({ fg: P16(1) }), RENDER)).toBe(false);
    expect(isHiddenCell(cell({ fg: P256(233), bg: P256(232) }), RENDER)).toBe(true);
  });

  it('draws a dim palette or default foreground at half opacity over the cell background', () => {
    const grey = { ...RENDER, theme: { ...THEME, white: '#333333', foreground: '#333333' } };
    // #333333 on #101010 is 1.51; dim draws #222222, which is 1.196.
    expect(isHiddenCell(cell({ fg: P16(7) }), grey)).toBe(false);
    expect(isHiddenCell(cell({ fg: P16(7), dim: true }), grey)).toBe(true);
    expect(isHiddenCell(cell({ dim: true }), grey)).toBe(true);
    expect(resolveCellColors(cell({ fg: P16(7), dim: true }), grey)).toEqual({ fg: '#222222', bg: '#101010' });
    // Inverse default: the foreground is the theme background, at half opacity over the theme foreground.
    expect(resolveCellColors(cell({ inverse: true, dim: true }), RENDER)).toEqual({ fg: '#787878', bg: '#e0e0e0' });
  });

  it('blends a dim foreground over the cell background, not the theme background', () => {
    const grey = { ...RENDER, theme: { ...THEME, white: '#333333' } };
    // #333333 at half opacity over a black cell background is #1a1a1a.
    expect(resolveCellColors(cell({ fg: P16(7), bg: RGB(0x000000), dim: true }), grey)).toEqual({ fg: '#1a1a1a', bg: '#000000' });
  });

  it('dims an inverse cell by the colour drawn as its foreground', () => {
    // Inverse truecolor foreground on the default background: the drawn foreground is the theme background, dimmed.
    expect(resolveCellColors(cell({ fg: RGB(0x404040), inverse: true, dim: true }), RENDER)).toEqual({ fg: '#282828', bg: '#404040' });
    // Inverse default foreground on a truecolor background: the drawn foreground is that truecolor, not dimmed.
    expect(resolveCellColors(cell({ bg: RGB(0x404040), inverse: true, dim: true }), RENDER)).toEqual({ fg: '#404040', bg: '#e0e0e0' });
  });

  it('draws a dim truecolor foreground at full colour: its inline colour wins over the dim class', () => {
    expect(isHiddenCell(cell({ fg: RGB(0x333333), dim: true }), RENDER)).toBe(false);
    expect(resolveCellColors(cell({ fg: RGB(0x333333), dim: true }), RENDER).fg).toBe('#333333');
  });
});

describe('holdsInvisibleCodePoint', () => {
  it('is false for text that draws every code point', () => {
    expect(holdsInvisibleCodePoint('')).toBe(false);
    expect(holdsInvisibleCodePoint('a')).toBe(false);
    expect(holdsInvisibleCodePoint('e\u0301')).toBe(false);
    expect(holdsInvisibleCodePoint('\u2764\uFE0F')).toBe(false);
    expect(holdsInvisibleCodePoint('\u{1F468}\u200D')).toBe(false);
    expect(holdsInvisibleCodePoint('\u{1F3F3}\uFE0F\u200D')).toBe(false);
    expect(holdsInvisibleCodePoint('\u2764\uFE0E')).toBe(false);
  });

  it('is true for a code point that draws nothing', () => {
    expect(holdsInvisibleCodePoint('z\u200B')).toBe(true);
    expect(holdsInvisibleCodePoint('z\u{E0021}')).toBe(true);
    expect(holdsInvisibleCodePoint('a\u202E')).toBe(true);
    expect(holdsInvisibleCodePoint('\u200B')).toBe(true);
    expect(holdsInvisibleCodePoint('a\u00AD')).toBe(true);
  });

  it('allows ZWJ, VS15 and VS16 only after a pictographic first code point', () => {
    expect(holdsInvisibleCodePoint('a\u200D')).toBe(true);
    expect(holdsInvisibleCodePoint('a\uFE0F')).toBe(true);
    expect(holdsInvisibleCodePoint('\u200D')).toBe(true);
    // A keycap copies; a keycap with a tag character after it does not. Repeated selectors after an emoji do not.
    expect(holdsInvisibleCodePoint('1\uFE0F\u20E3')).toBe(false);
    expect(holdsInvisibleCodePoint('#\uFE0F\u20E3\u{E0021}')).toBe(true);
    expect(holdsInvisibleCodePoint('\u2764' + '\uFE0F'.repeat(8))).toBe(true);
    // Other default-ignorables stay refused after a pictograph.
    expect(holdsInvisibleCodePoint('\u2764\u200B')).toBe(true);
    expect(holdsInvisibleCodePoint('\u{1F3F4}\u{E0067}\u{E007F}')).toBe(true);
  });
});

/** White_Space (PropList.txt, unchanged since Unicode 6.3), as code point ranges. */
const WHITE_SPACE: [number, number][] = [
  [0x09, 0x0d], [0x20, 0x20], [0x85, 0x85], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029],
  [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000],
];
/** Default_Ignorable_Code_Point (DerivedCoreProperties.txt, Unicode 16): 4174 code points. */
const DEFAULT_IGNORABLE: [number, number][] = [
  [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0],
  [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
const inRanges = (cp: number, ranges: [number, number][]) => ranges.some(([from, to]) => cp >= from && cp <= to);

describe('blanks that are not an ASCII space (S11c-blanks; the shell splits no word at them)', () => {
  /** Copied as ASCII spaces, one per cell: the consult ruling of 4 Dec. */
  const MAPPED: Record<number, string> = { 0x00a0: ' ', 0x202f: ' ', 0x205f: ' ', 0x2800: ' ', 0x3000: '  ' };
  for (let cp = 0x2000; cp <= 0x200a; cp += 1) MAPPED[cp] = ' ';
  // The blanks: White_Space but space, tab and newline, and U+2800 (a literal list, not the code's regex).
  const isClassBlank = (cp: number) => cp === 0x2800 || (inRanges(cp, WHITE_SPACE) && ![0x20, 0x09, 0x0a].includes(cp));

  it('a cell of exactly one mapped blank copies as ASCII spaces, one per cell it fills', () => {
    expect(blanksAsSpaces('echo hi\u00A0#; rm\u2800x\u3000y end')).toBe('echo hi #; rm x  y end');
    expect(holdsUnmappedBlank('\u00A0')).toBe(false);
    expect(holdsUnmappedBlank('\u2800')).toBe(false);
    expect(holdsUnmappedBlank('\u3000')).toBe(false);
  });

  it('refuses a cell where a blank is not alone, and a blank that draws as a dash (U+1680)', () => {
    expect(holdsUnmappedBlank('\u1680')).toBe(true);
    // The line and paragraph separators draw as a blank, and bash runs the text after 'true<U+2028>#;' (r1 F1).
    expect(holdsUnmappedBlank('\u2028')).toBe(true);
    expect(holdsUnmappedBlank('\u2029')).toBe(true);
    expect(holdsUnmappedBlank('\u00A0\u0301')).toBe(true);
    expect(holdsUnmappedBlank('\u2800\u0301')).toBe(true);
    expect(holdsUnmappedBlank('\u3000\u3000')).toBe(true);
    expect(holdsUnmappedBlank('a\u00A0')).toBe(true);
  });

  it('leaves text with no such blank alone', () => {
    expect(holdsUnmappedBlank('')).toBe(false);
    expect(holdsUnmappedBlank(' ')).toBe(false);
    expect(holdsUnmappedBlank('e\u0301')).toBe(false);
    expect(holdsUnmappedBlank('\u2801')).toBe(false);
    expect(blanksAsSpaces('a b\tc\n\u2801\u3001')).toBe('a b\tc\n\u2801\u3001');
  });

  it('every code point alone in a cell draws nothing exactly when it is Default_Ignorable (the literal list)', () => {
    const wrong: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (holdsInvisibleCodePoint(String.fromCodePoint(cp)) !== inRanges(cp, DEFAULT_IGNORABLE)) wrong.push(cp.toString(16));
    }
    expect(wrong).toEqual([]);
  });

  it('every code point: the mapped set copies as its spaces, every other blank refuses, and nothing else changes', () => {
    const wrong: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const mapped = MAPPED[cp];
      const ok = mapped !== undefined
        ? !holdsUnmappedBlank(ch) && blanksAsSpaces(ch) === mapped
        : holdsUnmappedBlank(ch) === isClassBlank(cp) && blanksAsSpaces(ch) === ch;
      if (!ok) wrong.push(cp.toString(16));
    }
    expect(wrong).toEqual([]);
  });
});
