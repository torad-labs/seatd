/**
 * What a string costs on the wire: its UTF-8 bytes once JSON has escaped it, the quotes left out.
 * That is what a frame carries, so a bound measured this way holds whatever the text contains:
 * plain text costs its UTF-8 bytes, and a quote, a backslash or a control character costs its
 * escape. Each verb that keeps its reply inside one frame (`MAX_FRAME_BYTES`, 256 KiB) holds its
 * own bound beside its handler and measures it here.
 */

const HIGH_SURROGATE_FIRST = 0xd8_00;
const LOW_SURROGATE_FIRST = 0xdc_00;
const SURROGATE_END = 0xe0_00;

// The UTF-16 units JSON writes as a two-character escape: `\"`, `\\`, `\b`, `\t`, `\n`, `\f` and `\r`.
const QUOTE_UNIT = 0x22;
const BACKSLASH_UNIT = 0x5c;
const BACKSPACE_UNIT = 0x08;
const TAB_UNIT = 0x09;
const LINE_FEED_UNIT = 0x0a;
const FORM_FEED_UNIT = 0x0c;
const CARRIAGE_RETURN_UNIT = 0x0d;
/** The first unit that is not a control character. */
const FIRST_NON_CONTROL_UNIT = 0x20;
/** The first unit that takes more than one UTF-8 byte. */
const FIRST_NON_ASCII_UNIT = 0x80;
/** The first unit that takes more than two UTF-8 bytes. */
const FIRST_THREE_BYTE_UNIT = 0x8_00;

/** What a unit JSON writes as a two-character escape costs. */
const SHORT_ESCAPE_BYTES = 2;
/** What a unit JSON writes as `\uXXXX` costs: every other control character and a lone surrogate. */
const UNICODE_ESCAPE_BYTES = 6;
/** What a unit from the first three-byte unit up to the surrogates, or past them, costs in UTF-8. */
const THREE_BYTE_UTF8_BYTES = 3;
/** What a surrogate pair, one code point past the basic plane, costs in UTF-8. */
const SURROGATE_PAIR_BYTES = 4;

function isHighSurrogate(unit: number): boolean {
  return unit >= HIGH_SURROGATE_FIRST && unit < LOW_SURROGATE_FIRST;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= LOW_SURROGATE_FIRST && unit < SURROGATE_END;
}

function isShortEscape(unit: number): boolean {
  return (
    unit === QUOTE_UNIT ||
    unit === BACKSLASH_UNIT ||
    unit === BACKSPACE_UNIT ||
    unit === TAB_UNIT ||
    unit === LINE_FEED_UNIT ||
    unit === FORM_FEED_UNIT ||
    unit === CARRIAGE_RETURN_UNIT
  );
}

/** What one UTF-16 unit that is not part of a surrogate pair costs inside a JSON string. */
function unitBytes(unit: number): 1 | 2 | 3 | 6 {
  if (isShortEscape(unit)) {
    return SHORT_ESCAPE_BYTES;
  }
  if (unit < FIRST_NON_CONTROL_UNIT) {
    // Every other control character is written `\u00XX`.
    return UNICODE_ESCAPE_BYTES;
  }
  if (unit < FIRST_NON_ASCII_UNIT) {
    return 1;
  }
  if (unit < FIRST_THREE_BYTE_UNIT) {
    return 2;
  }
  if (unit >= HIGH_SURROGATE_FIRST && unit < SURROGATE_END) {
    // A lone surrogate is not valid UTF-8, so JSON writes it `\uXXXX`.
    return UNICODE_ESCAPE_BYTES;
  }
  return THREE_BYTE_UTF8_BYTES;
}

/** Whether the unit at `index` opens a surrogate pair: a high surrogate followed by a low one. */
function opensPair(text: string, index: number): boolean {
  return (
    isHighSurrogate(text.charCodeAt(index)) &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
  );
}

/**
 * Where the longest tail of `text` that costs at most `budget` begins. It walks back from the end
 * one code point at a time and never splits a surrogate pair, so it reads at most `budget` units.
 */
function tailStart(text: string, budget: number): number {
  let start = text.length;
  let used = 0;
  while (start > 0) {
    const unit = text.charCodeAt(start - 1);
    const isPair = isLowSurrogate(unit) && start >= 2 && isHighSurrogate(text.charCodeAt(start - 2));
    let cost: number = unitBytes(unit);
    let width = 1;
    if (isPair) {
      cost = SURROGATE_PAIR_BYTES;
      width = 2;
    }
    if (used + cost > budget) {
      break;
    }
    used += cost;
    start -= width;
  }
  return start;
}

/** The UTF-8 bytes `text` takes inside a JSON string on the wire, the quotes left out. */
export function jsonStringBytes(text: string): number {
  let total = 0;
  let index = 0;
  while (index < text.length) {
    if (opensPair(text, index)) {
      total += SURROGATE_PAIR_BYTES;
      index += 2;
    } else {
      const cost: number = unitBytes(text.charCodeAt(index));
      total += cost;
      index += 1;
    }
  }
  return total;
}

/**
 * `text` cut into consecutive pieces that each cost at most `maxBytes` inside a JSON string, so
 * joining them gives `text` back. A cut lands between code points, never inside a surrogate pair.
 * Text that fits is one piece, empty text included. A single code point costing more than
 * `maxBytes`, which only a budget under six bytes allows, is a piece of its own.
 */
export function splitByJsonBytes(text: string, maxBytes: number): readonly string[] {
  const pieces: string[] = [];
  let start = 0;
  let used = 0;
  let index = 0;
  while (index < text.length) {
    const isPair = opensPair(text, index);
    let cost: number = unitBytes(text.charCodeAt(index));
    let width = 1;
    if (isPair) {
      cost = SURROGATE_PAIR_BYTES;
      width = 2;
    }
    if (used + cost > maxBytes && index > start) {
      pieces.push(text.slice(start, index));
      start = index;
      used = 0;
    }
    used += cost;
    index += width;
  }
  pieces.push(text.slice(start));
  return pieces;
}

/**
 * `text` as it is when it fits `maxBytes`, otherwise its end led by `marker`, the two together
 * within `maxBytes`. The end is what is kept because it is the newest.
 */
export function keepTail(
  text: string,
  limits: { readonly maxBytes: number; readonly marker: string },
): string {
  if (tailStart(text, limits.maxBytes) === 0) {
    return text;
  }
  const budget = limits.maxBytes - jsonStringBytes(limits.marker);
  return limits.marker + text.slice(tailStart(text, budget));
}
