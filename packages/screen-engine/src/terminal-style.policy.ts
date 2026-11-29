import type { RioScreenCellStyle as CellStyle } from "./rio-screen.types.ts";

const ESC = "\u001b";

const SGR_RESET = 0;
const SGR_BOLD = 1;
const SGR_DIM = 2;
const SGR_ITALIC = 3;
const SGR_UNDERLINE = 4;
const SGR_BLINK = 5;
const SGR_INVERSE = 7;
const SGR_INVISIBLE = 8;
const SGR_STRIKETHROUGH = 9;
const SGR_OVERLINE = 53;
const SGR_FG_BASE = 30;
const SGR_FG_BRIGHT_BASE = 90;
const SGR_FG_EXTENDED = 38;
const SGR_FG_DEFAULT = 39;
const SGR_BG_BASE = 40;
const SGR_BG_BRIGHT_BASE = 100;
const SGR_BG_EXTENDED = 48;
const SGR_BG_DEFAULT = 49;
const SGR_UNDERLINE_COLOR_EXTENDED = 58;
const SGR_UNDERLINE_COLOR_DEFAULT = 59;
const SGR_EXTENDED_RGB = 2;
const SGR_EXTENDED_PALETTE = 5;

const COLOR_KIND_DEFAULT = 0;
const COLOR_KIND_RGB = 2;
const PALETTE_BASIC_COUNT = 8;
const PALETTE_BRIGHT_COUNT = 16;
const RGB_CHANNEL_RANGE = 256;
const RGB_RED_DIVISOR: number = RGB_CHANNEL_RANGE * RGB_CHANNEL_RANGE;

/** SGR 4 for a plain underline, SGR 4:n for the styled underlines terminals read after it. */
function underlineSequence(underlineStyle: number): string {
  if (underlineStyle > 1) {
    return `${CSI}${SGR_UNDERLINE}:${underlineStyle}m`;
  }
  return `${CSI}${SGR_UNDERLINE}m`;
}

function colorParameters(axis: {
  kind: number;
  value: number;
  base: number;
  brightBase: number;
  extended: number;
  fallback: number;
}): number[] {
  if (axis.kind === COLOR_KIND_DEFAULT) {
    return [axis.fallback];
  }
  if (axis.kind === COLOR_KIND_RGB) {
    return [
      axis.extended,
      SGR_EXTENDED_RGB,
      Math.floor(axis.value / RGB_RED_DIVISOR) % RGB_CHANNEL_RANGE,
      Math.floor(axis.value / RGB_CHANNEL_RANGE) % RGB_CHANNEL_RANGE,
      axis.value % RGB_CHANNEL_RANGE,
    ];
  }
  if (axis.value < 0) {
    return [axis.fallback];
  }
  // `base != extended` keeps the underline-colour axis on the extended form: it calls here with
  // base 58, which has no short form, so palette indices 0..7 must not emit `base + value`
  // (`screen/Viewport.kt:338-352`).
  if (axis.value < PALETTE_BASIC_COUNT && axis.base !== axis.extended) {
    return [axis.base + axis.value];
  }
  if (axis.value < PALETTE_BRIGHT_COUNT && axis.brightBase !== axis.extended) {
    return [axis.brightBase + (axis.value - PALETTE_BASIC_COUNT)];
  }
  return [axis.extended, SGR_EXTENDED_PALETTE, axis.value];
}

function sequence(parameters: readonly number[]): string {
  return `${CSI}${parameters.join(";")}m`;
}

/** The renderer's run boundary: two cells share one SGR sequence exactly when every field matches. */
export function isSameStyle(first: CellStyle, second: CellStyle): boolean {
  return (
    first.fgKind === second.fgKind &&
    first.bgKind === second.bgKind &&
    first.fg === second.fg &&
    first.bg === second.bg &&
    first.isBold === second.isBold &&
    first.isDim === second.isDim &&
    first.isItalic === second.isItalic &&
    first.isUnderline === second.isUnderline &&
    first.isBlink === second.isBlink &&
    first.isInverse === second.isInverse &&
    first.isInvisible === second.isInvisible &&
    first.isStrikethrough === second.isStrikethrough &&
    first.isOverline === second.isOverline &&
    first.underlineStyle === second.underlineStyle &&
    first.underlineColorKind === second.underlineColorKind &&
    first.underlineColor === second.underlineColor &&
    first.isDefault === second.isDefault
  );
}

/** The complete style as an absolute sequence: reset, then every attribute the cell carries. */
export function sgrFor(style: CellStyle): string {
  const attributes = [SGR_RESET];
  if (style.isBold) {
    attributes.push(SGR_BOLD);
  }
  if (style.isDim) {
    attributes.push(SGR_DIM);
  }
  if (style.isItalic) {
    attributes.push(SGR_ITALIC);
  }
  if (style.isBlink) {
    attributes.push(SGR_BLINK);
  }
  if (style.isInverse) {
    attributes.push(SGR_INVERSE);
  }
  if (style.isInvisible) {
    attributes.push(SGR_INVISIBLE);
  }
  if (style.isStrikethrough) {
    attributes.push(SGR_STRIKETHROUGH);
  }
  if (style.isOverline) {
    attributes.push(SGR_OVERLINE);
  }
  let out = sequence(attributes);
  if (style.isUnderline) {
    out += underlineSequence(style.underlineStyle);
  }
  out += sequence(
    colorParameters({
      kind: style.fgKind,
      value: style.fg,
      base: SGR_FG_BASE,
      brightBase: SGR_FG_BRIGHT_BASE,
      extended: SGR_FG_EXTENDED,
      fallback: SGR_FG_DEFAULT,
    }),
  );
  out += sequence(
    colorParameters({
      kind: style.bgKind,
      value: style.bg,
      base: SGR_BG_BASE,
      brightBase: SGR_BG_BRIGHT_BASE,
      extended: SGR_BG_EXTENDED,
      fallback: SGR_BG_DEFAULT,
    }),
  );
  if (style.underlineColorKind !== COLOR_KIND_DEFAULT) {
    out += sequence(
      colorParameters({
        kind: style.underlineColorKind,
        value: style.underlineColor,
        base: SGR_UNDERLINE_COLOR_EXTENDED,
        brightBase: SGR_UNDERLINE_COLOR_EXTENDED,
        extended: SGR_UNDERLINE_COLOR_EXTENDED,
        fallback: SGR_UNDERLINE_COLOR_DEFAULT,
      }),
    );
  }
  return out;
}

export const CSI: string = `${ESC}[`;
