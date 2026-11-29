/*
 * The character scanning seatd's cap grammar shares, as the systemd memory grammar it follows does: the two whitespace sets, ASCII digits in
 * a radix, and skipping a run of whitespace.
 */

const HEX_LETTER_VALUE_OFFSET = 10;

/** systemd's WHITESPACE macro, used by parse_size's strspn calls. */
const SYSTEMD_WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\n", "\r"]);
/** The C isspace set strtoull and strtol skip before a digit: wider by \v and \f. */
const STRTOULL_WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\n", "\u000B", "\u000C", "\r"]);

/** The index of the first character at or after `from` that is not in the set. */
function skipWhile(raw: string, from: number, set: ReadonlySet<string>): number {
  let index = from;
  while (index < raw.length && set.has(raw.charAt(index))) {
    index += 1;
  }
  return index;
}

export function isAsciiDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

/** The value of an ASCII digit or hex letter in `radix`, or -1 when it is not a digit of it. */
export function asciiDigitValue(char: string, radix: number): number {
  let digit: number;
  if (char >= "0" && char <= "9") {
    digit = char.charCodeAt(0) - "0".charCodeAt(0);
  } else if (char >= "a" && char <= "f") {
    digit = char.charCodeAt(0) - "a".charCodeAt(0) + HEX_LETTER_VALUE_OFFSET;
  } else if (char >= "A" && char <= "F") {
    digit = char.charCodeAt(0) - "A".charCodeAt(0) + HEX_LETTER_VALUE_OFFSET;
  } else {
    return -1;
  }
  if (digit >= radix) {
    return -1;
  }
  return digit;
}

/** The index of the first character at or after `from` that systemd's WHITESPACE does not name. */
export function skipSystemdWhitespace(raw: string, from: number): number {
  return skipWhile(raw, from, SYSTEMD_WHITESPACE);
}

/** The index of the first character at or after `from` that C's isspace set, which strtoull skips, does not name. */
export function skipStrtoullWhitespace(raw: string, from: number): number {
  return skipWhile(raw, from, STRTOULL_WHITESPACE);
}
