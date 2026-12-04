import { describe, expect, it } from 'vitest';
import {
  COLOR_MODE,
  holdsInvisibleCodePoint,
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
