import { asciiDigitValue, skipStrtoullWhitespace } from "./cap-scan.policy.ts";

/*
 * seatd's cap grammar for a share of memory: a systemd memory property's percent forms, `%`, `‰` and `‱`, as
 * parse_permyriad reads them
 * (`Main.kt:397-711`): systemd's parse_parts_value on each symbol, and safe_atoi for the whole part.
 */

const PERMYRIAD_CEILING = 10_000;
const INT_MAX = 2_147_483_647;
const DECIMAL_RADIX = 10;
const OCTAL_RADIX = 8;
const HEX_RADIX = 16;

/**
 * strtol(text, &end, 0) plus safe_atoi's full-consumption and Int-range contract: leading
 * isspace, an optional sign, then 0x hex, leading-0 octal or decimal, and no trailing junk.
 */
function parseSignedBase0(text: string): number | undefined {
  let index = skipStrtoullWhitespace(text, 0);
  let isNegative = false;
  if (text[index] === "+" || text[index] === "-") {
    isNegative = text[index] === "-";
    index += 1;
  }
  let radix = DECIMAL_RADIX;
  if (text[index] === "0") {
    if (text[index + 1] === "x" || text[index + 1] === "X") {
      radix = HEX_RADIX;
      index += 2;
    } else {
      radix = OCTAL_RADIX;
    }
  }
  if (index >= text.length) {
    return undefined;
  }
  let magnitude = 0;
  for (let position = index; position < text.length; position += 1) {
    const digit = asciiDigitValue(text.charAt(position), radix);
    if (digit === -1) {
      return undefined;
    }
    magnitude = magnitude * radix + digit;
    if (magnitude > INT_MAX) {
      return undefined;
    }
  }
  if (isNegative) {
    return -magnitude;
  }
  return magnitude;
}

/** The fraction's digits as a count of permyriad, `places` digits at most, or undefined when systemd refuses them. */
function parseFraction(body: string, dotIndex: number, places: number): number | undefined {
  const digits = body.length - dotIndex - 1;
  if (digits < 1 || digits > places) {
    return undefined;
  }
  let accumulated = 0;
  for (let position = dotIndex + 1; position < body.length; position += 1) {
    const digit = asciiDigitValue(body.charAt(position), DECIMAL_RADIX);
    if (digit === -1) {
      return undefined;
    }
    accumulated = accumulated * DECIMAL_RADIX + digit;
  }
  return accumulated * DECIMAL_RADIX ** (places - digits);
}

/**
 * systemd's parse_parts_value for one symbol: the raw value must end with the symbol and may
 * carry at most `places` fractional digits, scaled up to permyriad.
 */
function parsePartsValue(raw: string, symbol: string, places: number): number | undefined {
  if (raw.length === 0 || raw.at(-1) !== symbol) {
    return undefined;
  }
  const body = raw.slice(0, -1);
  const scale = DECIMAL_RADIX ** places;
  let fraction = 0;
  let intPart = body;
  const dotIndex = body.indexOf(".");
  if (places > 0 && dotIndex >= 0) {
    const scaled = parseFraction(body, dotIndex, places);
    if (scaled === undefined) {
      return undefined;
    }
    fraction = scaled;
    intPart = body.slice(0, dotIndex);
  }
  const whole = parseSignedBase0(intPart);
  if (whole === undefined || whole < 0) {
    return undefined;
  }
  if (whole > Math.floor((INT_MAX - fraction) / scale)) {
    return undefined;
  }
  return whole * scale + fraction;
}

/** A permyriad within the ceiling, or undefined: above it is out of range, which systemd then retries as a size. */
function withinCeiling(permyriad: number | undefined): number | undefined {
  if (permyriad === undefined || permyriad > PERMYRIAD_CEILING) {
    return undefined;
  }
  return permyriad;
}

/** parse_permyriad: above the ceiling is out of range, which systemd then retries as a size. */
export function parseMemoryPermyriad(raw: string): number | undefined {
  const myriad = parsePartsValue(raw, "‱", 0);
  if (myriad !== undefined) {
    return withinCeiling(myriad);
  }
  const mille = parsePartsValue(raw, "‰", 1);
  if (mille !== undefined) {
    return withinCeiling(mille);
  }
  return withinCeiling(parsePartsValue(raw, "%", 2));
}
