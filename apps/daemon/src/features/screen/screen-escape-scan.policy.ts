const INTERMEDIATE_FIRST = 0x20;
const INTERMEDIATE_LAST = 0x2f;
const CSI_FINAL_FIRST = 0x40;
const CSI_FINAL_LAST = 0x7e;
const CSI_INTRODUCER = "[";
/** The introducers of the string sequences: OSC, DCS, SOS, PM and APC, each ended by ST or, for OSC, BEL. */
const STRING_INTRODUCERS = new Set(["]", "P", "X", "^", "_"]);
const OSC_INTRODUCER = "]";
const STRING_TERMINATOR_FINAL = "\\";

const INCOMPLETE: EscapeScan = { kind: "incomplete" };

function skippedTo(next: number | undefined): EscapeScan {
  if (next === undefined) {
    return INCOMPLETE;
  }
  return { kind: "skipped", next };
}

/** Where a string sequence ends when its body meets an escape at `index`. */
function endOfStringAtEscape(text: string, index: number): number | undefined {
  const next = text[index + 1];
  if (next === undefined) {
    return undefined;
  }
  // ST ends the string. Any other escape ends it too, and is parsed as its own sequence.
  if (next === STRING_TERMINATOR_FINAL) {
    return index + 2;
  }
  return index;
}

/** Skips a string sequence's body. Returns the index after its terminator, or undefined if it has none yet. */
function scanString(text: string, start: number): number | undefined {
  const isOsc = text[start + 1] === OSC_INTRODUCER;
  let index = start + 2;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === BELL_CODE && isOsc) {
      return index + 1;
    }
    if (code === ESCAPE_CODE) {
      return endOfStringAtEscape(text, index);
    }
    index += 1;
  }
  return undefined;
}

/** ESC, any intermediates such as the `(` of a charset designation, then one final byte. */
function scanIntermediates(text: string, start: number): number | undefined {
  let index = start + 1;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < INTERMEDIATE_FIRST || code > INTERMEDIATE_LAST) {
      return index + 1;
    }
    index += 1;
  }
  return undefined;
}

function scanControl(text: string, start: number): EscapeScan {
  let index = start + 2;
  let parameters = "";
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code >= CSI_FINAL_FIRST && code <= CSI_FINAL_LAST) {
      return { kind: "control", parameters, final: text[index] ?? "", next: index + 1 };
    }
    parameters += text[index] ?? "";
    index += 1;
  }
  return INCOMPLETE;
}

function parameterNumber(part: string): number {
  if (part === "") {
    return 0;
  }
  const value = Number.parseInt(part, 10);
  if (Number.isNaN(value)) {
    return 0;
  }
  return value;
}

/** What reading one escape sequence found. */
export type EscapeScan =
  /** The text ends inside the sequence, so the caller keeps it for the next feed. */
  | { readonly kind: "incomplete" }
  /** A sequence a terminal has no meaning to act on here, consumed up to `next`. */
  | { readonly kind: "skipped"; readonly next: number }
  /** A CSI sequence, split into its parameter text and its final byte, consumed up to `next`. */
  | { readonly kind: "control"; readonly parameters: string; readonly final: string; readonly next: number };

/** A CSI sequence's parameter text, read: whether it was private (`?`), and its numbers. */
export interface ControlParameters {
  readonly isPrivate: boolean;
  readonly numbers: readonly number[];
}

/**
 * Reads one escape sequence starting at `start`, without applying it. Answers `incomplete` when the
 * text ends inside it, so the caller keeps it for the next feed.
 */
export function scanEscape(text: string, start: number): EscapeScan {
  const introducer = text[start + 1];
  if (introducer === undefined) {
    return INCOMPLETE;
  }
  if (STRING_INTRODUCERS.has(introducer)) {
    return skippedTo(scanString(text, start));
  }
  if (introducer !== CSI_INTRODUCER) {
    return skippedTo(scanIntermediates(text, start));
  }
  return scanControl(text, start);
}

/** Reads a CSI sequence's parameter text into numbers; a missing or malformed one is 0. */
export function readControlParameters(parameters: string): ControlParameters {
  const isPrivate = parameters.startsWith("?");
  let digits = parameters;
  if (isPrivate) {
    digits = parameters.slice(1);
  }
  return { isPrivate, numbers: digits.split(";").map(parameterNumber) };
}

export const ESCAPE_CODE = 0x1b;
export const BELL_CODE = 0x07;
