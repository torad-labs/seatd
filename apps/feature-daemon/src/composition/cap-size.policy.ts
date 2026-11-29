import { err, ok, type Result } from "#kernel/result.ts";
import { parseMemoryPermyriad } from "./cap-percent.policy.ts";
import { isAsciiDigit, skipStrtoullWhitespace, skipSystemdWhitespace } from "./cap-scan.policy.ts";

// ── seatd's cap sizes, read as systemd reads a memory value ─────────────────────
//
// A statement-for-statement port of the legacy's validated grammar (`Main.kt:397-711`), which is
// itself a port of systemd's own parsers (bus-unit-util's property front end, percent-util's
// parse_parts_value, parse-util's parse_size), pinned to receipts taken on this host with
// `systemd-run --user --scope -p <Prop>=<v> -- /bin/true`. The rules that are not obvious:
//
//  1. `infinity` compares exactly. Whitespace tolerance does not generalize off the size branch.
//  2. A percent's whole part parses base 0: "0x10%" is 16%, "010%" is 8%, "08%" is refused.
//  3. Size terms sum, and each term's suffix must rank strictly below the previous one.
//  4. Inside a size, two whitespace sets are distinct: systemd's (" \t\n\r") runs at term start
//     and between digits and suffix; strtoull's wider set (adding \v and \f) runs before digits.
//     Trailing whitespace is legal only after the implicit empty suffix.
//  5. Overflow refuses rather than saturates, and a fraction needs one whole unit of headroom —
//     "15E" is accepted, "15.1E" refused. systemd computes that headroom in uint64, so it wraps
//     at the top: "18446744073709551615.5K" is accepted. u64 arithmetic here is mod 2^64, so
//     the wrap is reproduced rather than approximated.
//  6. Zero is the only per-property difference: refused for MemoryHigh and MemoryMax, accepted
//     for MemorySwapMax.
//
// One deliberate narrowing, inherited from the legacy: "0b…%" and "0o…%" binary and octal
// percent prefixes, which this host's strtol honors, are refused everywhere, because their
// acceptance is a property of the runner's libc rather than of systemd.

const IMPLICIT_SUFFIX_INDEX = 7;
const MEMORY_SUFFIX_CHARS = ["E", "P", "T", "G", "M", "K", "B"] as const;
const KIBI = 1024n;
const UINT64_BITS = 64n;
const UINT64_MODULUS: bigint = 2n ** UINT64_BITS;
const UINT64_MAX: bigint = UINT64_MODULUS - 1n;
/**
 * systemd's iec table for base 1024, in its order: E is the sixth power of 1024 and each suffix after it
 * one power lower, down to K, and B and the implicit empty suffix at index 7 are one.
 */
const MEMORY_SUFFIX_FACTORS: readonly bigint[] = Array.from(
  { length: IMPLICIT_SUFFIX_INDEX + 1 },
  (_unused, suffix) => KIBI ** BigInt(Math.max(MEMORY_SUFFIX_CHARS.length - 1 - suffix, 0)),
);
/** How many tenths a fraction's digits are divided by, once per digit written. */
const FRACTION_DIGIT_DIVISOR = 10;

interface MemoryTermScan {
  readonly bytes: bigint;
  readonly nextSuffixStart: number;
  readonly nextPosition: number;
}

/** A term's whole units, and where the digits end. */
interface TermUnits {
  readonly units: bigint;
  readonly cursor: number;
}

/** A term's fraction, as digits and how many were written, and where the fraction ends. */
interface TermFraction {
  readonly digits: bigint;
  readonly places: number;
  readonly end: number;
}

/** ULong arithmetic wraps at 2^64. Every value wrapped here is not negative, so the remainder is its low 64 bits. */
function wrapUint64(total: bigint): bigint {
  return total % UINT64_MODULUS;
}

/** The byte count of one unit of the suffix at this index. */
function suffixFactor(suffix: number): bigint {
  const factor = MEMORY_SUFFIX_FACTORS[suffix];
  if (factor === undefined) {
    throw new Error(`no memory suffix at index ${suffix}`);
  }
  return factor;
}

/** The whole units a term opens with: after whitespace and a plus, a run of digits no wider than a u64. */
function scanTermUnits(raw: string, position: number): TermUnits | undefined {
  const termStart = skipSystemdWhitespace(raw, position);
  let cursor = skipStrtoullWhitespace(raw, termStart);
  if (raw[cursor] === "+") {
    cursor += 1;
  } else if (raw[cursor] === "-") {
    return undefined;
  }
  const digitsStart = cursor;
  while (isAsciiDigit(raw[cursor])) {
    cursor += 1;
  }
  if (cursor === digitsStart) {
    return undefined;
  }
  const units = BigInt(raw.slice(digitsStart, cursor));
  // toULongOrNull: a digit run beyond u64 is a refusal, never a saturation.
  if (units > UINT64_MAX) {
    return undefined;
  }
  return { units, cursor };
}

/** The fraction a term may carry after its units: a dot, and digits that fit a u64 when there are any. */
function scanTermFraction(raw: string, cursor: number): TermFraction | undefined {
  if (raw[cursor] !== ".") {
    return { digits: 0n, places: 0, end: cursor };
  }
  let end = cursor + 1;
  if (!isAsciiDigit(raw[end])) {
    return { digits: 0n, places: 0, end };
  }
  const fractionStart = end;
  while (isAsciiDigit(raw[end])) {
    end += 1;
  }
  const digits = BigInt(raw.slice(fractionStart, end));
  if (digits > UINT64_MAX) {
    return undefined;
  }
  return { digits, places: end - fractionStart, end };
}

/** The first suffix at or after `suffixStart` that the value spells at `end`, or past the last one. */
function suffixIndexAt(raw: string, end: number, suffixStart: number): number {
  let suffix = suffixStart;
  while (suffix < MEMORY_SUFFIX_CHARS.length) {
    if (raw[end] === MEMORY_SUFFIX_CHARS[suffix]) {
      break;
    }
    suffix += 1;
  }
  return suffix;
}

/**
 * The fraction's bytes. The fraction is divided by ten once per digit written, then scaled and
 * truncated, so its leading zeros are significant ("0.009K" is bytes, "0.0009K" is zero).
 */
function fractionBytesOf(fraction: TermFraction, factor: bigint): bigint {
  let scaled = Number(fraction.digits);
  for (let place = 0; place < fraction.places; place += 1) {
    scaled /= FRACTION_DIGIT_DIVISOR;
  }
  scaled *= Number(factor);
  return wrapUint64(BigInt(Math.trunc(scaled)));
}

/**
 * The running total with one term added, or undefined where systemd refuses it. ULong arithmetic
 * throughout: the headroom addition, the product and the running sum all wrap at 2^64, which is why
 * "18446744073709551615.5K" is accepted (its units + 1 wraps to zero and passes the headroom check).
 */
function addTerm(
  total: bigint,
  term: { readonly units: bigint; readonly fraction: TermFraction; readonly suffix: number },
): bigint | undefined {
  const { units, fraction, suffix } = term;
  const factor = suffixFactor(suffix);
  let headroom = 0n;
  if (fraction.digits > 0n) {
    headroom = 1n;
  }
  if (wrapUint64(units + headroom) > UINT64_MAX / factor) {
    return undefined;
  }
  const product = wrapUint64(units * factor);
  if (product > UINT64_MAX - total) {
    return undefined;
  }
  const accumulated: bigint = total + product;
  if (fraction.digits === 0n) {
    return accumulated;
  }
  const fractionBytes = fractionBytesOf(fraction, factor);
  if (fractionBytes > UINT64_MAX - accumulated) {
    return undefined;
  }
  return accumulated + fractionBytes;
}

/** One term of parse_size's loop. Undefined means systemd would refuse the value here. */
function scanMemoryTerm(
  raw: string,
  position: number,
  suffixStart: number,
  total: bigint,
): MemoryTermScan | undefined {
  const whole = scanTermUnits(raw, position);
  if (whole === undefined) {
    return undefined;
  }
  const fraction = scanTermFraction(raw, whole.cursor);
  if (fraction === undefined) {
    return undefined;
  }
  const end = skipSystemdWhitespace(raw, fraction.end);
  const suffix = suffixIndexAt(raw, end, suffixStart);
  if (suffix > IMPLICIT_SUFFIX_INDEX) {
    return undefined;
  }
  const bytes = addTerm(total, { units: whole.units, fraction, suffix });
  if (bytes === undefined) {
    return undefined;
  }
  let suffixWidth = 1;
  if (suffix === IMPLICIT_SUFFIX_INDEX) {
    suffixWidth = 0;
  }
  return { bytes, nextSuffixStart: suffix + 1, nextPosition: end + suffixWidth };
}

/** systemd's parse_size(raw, 1024): the byte count, or undefined where systemd would refuse. */
function memoryBytesOf(raw: string): bigint | undefined {
  let position = 0;
  let total = 0n;
  let suffixStart = 0;
  do {
    const scan = scanMemoryTerm(raw, position, suffixStart, total);
    if (scan === undefined) {
      return undefined;
    }
    total = scan.bytes;
    suffixStart = scan.nextSuffixStart;
    position = scan.nextPosition;
  } while (position < raw.length);
  return total;
}

/** systemd's whole share: a percent is parts of ten thousand of the host's memory. */
const PERMYRIAD_WHOLE = 10_000;

/** Whether systemd would accept the value for a memory property (`Main.kt:509-518`). */
export function isValidMemoryValue(raw: string, options: { readonly isZeroAllowed: boolean }): boolean {
  if (raw === "infinity") {
    return true;
  }
  const permyriad = parseMemoryPermyriad(raw);
  if (permyriad !== undefined) {
    return options.isZeroAllowed || permyriad > 0;
  }
  const bytes = memoryBytesOf(raw);
  if (bytes === undefined) {
    return false;
  }
  return options.isZeroAllowed || bytes > 0n;
}

/**
 * The bytes a memory value systemd accepts stands for, as a ceiling a caller's cap is held under: `infinity` is no
 * ceiling, a percent is that share of the host's memory, and a size is its bytes. A percent with no `hostBytes` is
 * refused, since its share cannot be known.
 */
export function memoryValueBytes(
  raw: string,
  hostBytes: number | undefined,
): Result<number | undefined, string> {
  if (raw === "infinity") {
    return ok(undefined);
  }
  const permyriad = parseMemoryPermyriad(raw);
  if (permyriad !== undefined) {
    if (hostBytes === undefined) {
      return err("is a share of the host's memory, which this daemon could not read from /proc/meminfo");
    }
    return ok(Math.floor((hostBytes * permyriad) / PERMYRIAD_WHOLE));
  }
  const bytes = memoryBytesOf(raw);
  if (bytes === undefined) {
    return err("is not a memory value systemd accepts");
  }
  return ok(Number(bytes));
}
