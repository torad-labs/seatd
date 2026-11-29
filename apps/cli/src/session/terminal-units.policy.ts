/**
 * The vocabulary of the `--safe` sanitizer (`safe-render.policy.ts`): the characters it names, what makes a
 * code unit text or a control, and the verdict on a finished CSI or OSC title. It reads one UTF-16 code
 * unit at a time, as the legacy read one `Char`.
 */

const CAN = "\u0018";
const SUB = "\u001a";
const C0_LAST_CODE = 0x1f;
/**
 * The private modes seat output may switch through `--safe`, alone or several in one sequence: cursor
 * visibility (25) and paste framing (2004), and what the mouse does in the seat's terminal, so it behaves as
 * with the program running there directly: cursor keys (1), the alternate screen (47, 1047, 1049), mouse
 * tracking (9, 1000, 1002, 1003), its coordinate encoding (1005, 1006, 1015) and alternate scroll (1007).
 */
const SEAT_PRIVATE_MODES: ReadonlySet<string> = new Set([
  "25",
  "2004",
  "1",
  "47",
  "1047",
  "1049",
  "9",
  "1000",
  "1002",
  "1003",
  "1005",
  "1006",
  "1015",
  "1007",
]);
/** Cursor visibility (25) is the one mode the allowlist names whose default is set. */
const CURSOR_VISIBLE_MODE = "25";
/** The single-character escapes that only move the cursor: save, restore, index, next line, reverse index. */
const VISUAL_ESC_FINALS: ReadonlySet<string> = new Set(["7", "8", "D", "E", "M"]);
/** The application keypad setter, only within a generated viewport paint. */
const VIEWPORT_INPUT_ESC_FINALS: ReadonlySet<string> = new Set(["="]);
/** The numeric keypad setter, the terminal's default, which asks it for nothing and passes everywhere. */
const RESET_ESC_FINALS: ReadonlySet<string> = new Set([">"]);
/** The final of a full reset (RIS, `ESC c`), which `reset` and `tput reset` send. */
const FULL_RESET_FINAL = "c";
/**
 * Focus reporting, which only a generated viewport checkpoint may turn on. Its reset passes everywhere:
 * turning reporting off asks the terminal for nothing, and the daemon's mode checkpoint resets it.
 */
const FOCUS_REPORTING = "1004";
/** Newline mode (LNM): a generated viewport checkpoint may set it, and its reset passes everywhere. */
const NEW_LINE_MODE_BODY = "20";
const DELETE_CODE = 0x7f;
const C1_FIRST_CODE = 0x80;
const C1_LAST_CODE = 0x9f;

/** The bytes `0x20` to `0x2F` follow an `ESC` before its final byte: the `(` of `ESC ( B`, the `#` of `ESC # 8`. */
const ESCAPE_INTERMEDIATE_FIRST_CODE = 0x20;
const ESCAPE_INTERMEDIATE_LAST_CODE = 0x2f;
/** The byte `0x30` to `0x7E` ends an `ESC` sequence, and `0x40` to `0x7E` ends a CSI. */
const ESCAPE_FINAL_FIRST_CODE = 0x30;
const CSI_FINAL_FIRST_CODE = 0x40;
const FINAL_LAST_CODE = 0x7e;

/** The CSI final bytes that only draw: SGR, cursor motion, erase, insert and delete, scroll, tabs, repeat. */
const VISUAL_CSI_FINALS: ReadonlySet<string> = new Set([
  "m",
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "f",
  "d",
  "J",
  "K",
  "X",
  "@",
  "P",
  "L",
  "M",
  "S",
  "T",
  "I",
  "Z",
  "g",
  "b",
  "r",
  "s",
  "u",
]);

function codeOf(unit: string): number {
  return unit.charCodeAt(0);
}

/** Any C0 control, DEL or C1 control: a title carrying one could re-emit a hostile sequence. */
function isControlUnit(unit: string): boolean {
  const code = codeOf(unit);
  return code <= C0_LAST_CODE || code === DELETE_CODE || isC1(unit);
}

/** An introducer is one unit, and one more when it starts with `ESC`: `ESC [` and `ESC ]` against C1's one. */
function introducerLengthOf(text: string): number {
  return 1 + Number(text.startsWith(ESC));
}

/** A terminator is one unit, and one more when it is `ESC \`: BEL and the C1 ST are one. */
function terminatorLengthOf(text: string): number {
  return 1 + Number(text.endsWith(`${ESC}\\`));
}

function isModeNumber(field: string): boolean {
  return field.length > 0 && [...field].every((unit) => unit >= "0" && unit <= "9");
}

function isPassedPrivateMode(
  mode: string,
  switching: { readonly final: string; readonly isViewportPaint: boolean },
): boolean {
  if (SEAT_PRIVATE_MODES.has(mode)) {
    return true;
  }
  return mode === FOCUS_REPORTING && (switching.isViewportPaint || switching.final === "l");
}

/** The private marker, allowed only on a switch of private modes the allowlist names. */
export const PRIVATE_MARKER = "?";
export const MAX_CSI_LENGTH = 256;
export const MAX_CONTROL_LENGTH = 4096;
export const ESC = "\u001b";
export const BEL = "\u0007";
export const C1_CSI = "\u009b";
export const C1_ST = "\u009c";

/**
 * What `--safe` writes for a full reset in the seat's output, in place of the reset itself: every mode the
 * allowlist lets the seat switch, focus reporting and newline mode back at the terminal's defaults, the numeric
 * keypad, no scroll region, default attributes and a cleared screen with the cursor home. So the terminal is
 * left with no mouse reporting, no alternate screen and normal cursor keys, as a reset leaves it with the
 * program running there directly, and alternate scroll off, as an attach keeps it for a program that never
 * asked (`seat-mouse-modes.policy.ts`), while nothing outside the allowlist reaches it.
 */
export const SAFE_FULL_RESET = [
  `${ESC}[${PRIVATE_MARKER}${[...SEAT_PRIVATE_MODES].filter((mode) => mode !== CURSOR_VISIBLE_MODE).join(";")}l`,
  `${ESC}[${PRIVATE_MARKER}${CURSOR_VISIBLE_MODE}h`,
  `${ESC}[${PRIVATE_MARKER}${FOCUS_REPORTING}l`,
  `${ESC}[${NEW_LINE_MODE_BODY}l`,
  `${ESC}>`,
  `${ESC}[r`,
  `${ESC}[0m`,
  `${ESC}[H`,
  `${ESC}[2J`,
].join("");

/**
 * What `--safe` draws for `ESC` and one final byte: the escape itself when it only moves the cursor or sets
 * the numeric keypad, or the application keypad within a generated viewport paint; the stand-in for a full
 * reset; undefined when the escape is dropped.
 */
export function passedEscape(final: string, isViewportPaint: boolean): string | undefined {
  if (final === FULL_RESET_FINAL) {
    return SAFE_FULL_RESET;
  }
  if (
    VISUAL_ESC_FINALS.has(final) ||
    RESET_ESC_FINALS.has(final) ||
    (isViewportPaint && VIEWPORT_INPUT_ESC_FINALS.has(final))
  ) {
    return `${ESC}${final}`;
  }
  return undefined;
}

/** The control-string families a C1 byte opens. */
export const C1_CONTROL_FAMILIES: ReadonlyMap<string, string> = new Map([
  ["\u009d", "OSC"],
  ["\u0090", "DCS"],
  ["\u009f", "APC"],
  ["\u009e", "PM"],
  ["\u0098", "SOS"],
]);

/** The control-string families `ESC` followed by this character opens. */
export const ESC_CONTROL_FAMILIES: ReadonlyMap<string, string> = new Map([
  ["]", "OSC"],
  ["P", "DCS"],
  ["_", "APC"],
  ["^", "PM"],
  ["X", "SOS"],
]);

export function isC1(unit: string): boolean {
  const code = codeOf(unit);
  return code >= C1_FIRST_CODE && code <= C1_LAST_CODE;
}

/** Tab, newline, carriage return and backspace, and anything that is not a C0, DEL or C1 control. */
export function isAllowedText(unit: string): boolean {
  if (unit === "\t" || unit === "\n" || unit === "\r" || unit === "\b") {
    return true;
  }
  const code = codeOf(unit);
  return code > C0_LAST_CODE && code !== DELETE_CODE && !isC1(unit);
}

/** The bytes `0x20` to `0x2F` that follow an `ESC` before its final byte. */
export function isEscapeIntermediate(unit: string): boolean {
  const code = codeOf(unit);
  return code >= ESCAPE_INTERMEDIATE_FIRST_CODE && code <= ESCAPE_INTERMEDIATE_LAST_CODE;
}

/** The byte `0x30` to `0x7E` that ends an `ESC` sequence. */
export function isEscapeFinal(unit: string): boolean {
  const code = codeOf(unit);
  return code >= ESCAPE_FINAL_FIRST_CODE && code <= FINAL_LAST_CODE;
}

export function isCsiFinal(unit: string): boolean {
  const code = codeOf(unit);
  return code >= CSI_FINAL_FIRST_CODE && code <= FINAL_LAST_CODE;
}

export function isCsiParameter(unit: string): boolean {
  return (unit >= "0" && unit <= "9") || unit === ";" || unit === ":";
}

/**
 * CAN and SUB, the two C0 controls that cancel an open sequence. rio-vt returns to its ground state on either
 * in every sequence state, and prints nothing for SUB (`crosswords/mod.rs`, `substitute`). A CSI or an `ESC`
 * sequence is already ended by any C0 control, so only a control string needs to ask.
 */
export function isCancel(unit: string): boolean {
  return unit === CAN || unit === SUB;
}

export function isCsiAbort(unit: string): boolean {
  return unit === ESC || codeOf(unit) <= C0_LAST_CODE || isC1(unit);
}

/**
 * True for a finished `OSC 0 ; title` or `OSC 2 ; title` whose title is plain text. A title carrying a
 * control character is refused, because an OSC 0 whose body embeds `ESC ] 52 ;` would otherwise smuggle
 * a clipboard write out whole. `buffer` is the string as it arrived, introducer and terminator included.
 */
export function isPlainOscTitle(family: string, buffer: string): boolean {
  if (family !== "OSC") {
    return false;
  }
  const introducerLength = introducerLengthOf(buffer);
  const terminatorLength = terminatorLengthOf(buffer);
  if (buffer.length < introducerLength + 2 + terminatorLength) {
    return false;
  }
  const body = buffer.slice(introducerLength);
  const title = buffer.slice(introducerLength + 2, buffer.length - terminatorLength);
  if (!(body.startsWith("0;") || body.startsWith("2;"))) {
    return false;
  }
  for (let index = 0; index < title.length; index += 1) {
    if (isControlUnit(title.charAt(index))) {
      return false;
    }
  }
  return true;
}

/** What `--safe` passes of a private mode switch, and whether that is the whole switch. */
export interface ModeSwitchVerdict {
  readonly passed: string;
  readonly isWhole: boolean;
}

/**
 * A private mode switch (`CSI ? Pm h` or `l`) through `--safe`: the modes the allowlist names pass, as one
 * switch, and the others are dropped, as a terminal ignores the modes it does not know while it keeps the
 * rest. The seat's private modes pass everywhere; focus reporting passes inside a generated viewport paint,
 * and its reset everywhere. Undefined when the sequence is not a switch of plain numbered private modes, so
 * queries, empty fields and intermediates are judged, and dropped, whole.
 */
export function privateModeSwitch(sequence: string, isViewportPaint: boolean): ModeSwitchVerdict | undefined {
  const introducer = sequence.slice(0, introducerLengthOf(sequence));
  const body = sequence.slice(introducer.length, -1);
  const final = sequence.at(-1) ?? "";
  if (!body.startsWith(PRIVATE_MARKER) || (final !== "h" && final !== "l")) {
    return undefined;
  }
  const modes = body.slice(PRIVATE_MARKER.length).split(";");
  if (!modes.every(isModeNumber)) {
    return undefined;
  }
  const kept = modes.filter((mode) => isPassedPrivateMode(mode, { final, isViewportPaint }));
  let passed = "";
  if (kept.length > 0) {
    passed = `${introducer}${PRIVATE_MARKER}${kept.join(";")}${final}`;
  }
  return { passed, isWhole: kept.length === modes.length };
}

/**
 * True for a finished CSI the allowlist passes: SGR, cursor motion, erase and the like, and newline mode's
 * reset. Private sequences are judged by `privateModeSwitch`, or not at all. `sequence` is the introducer,
 * the parameters and the final byte.
 */
export function isAllowedCsi(sequence: string): boolean {
  const body = sequence.slice(introducerLengthOf(sequence), -1);
  const final = sequence.at(-1) ?? "";
  if (body.startsWith(PRIVATE_MARKER)) {
    return false;
  }
  if (body === NEW_LINE_MODE_BODY && final === "l") {
    return true;
  }
  for (let index = 0; index < body.length; index += 1) {
    if (!isCsiParameter(body.charAt(index))) {
      return false;
    }
  }
  if (!VISUAL_CSI_FINALS.has(final)) {
    return false;
  }
  return (final !== "s" && final !== "u") || body.length === 0;
}

/**
 * What a generated viewport paint may switch beyond `isAllowedCsi`: newline mode, set as well as reset.
 * Raw output never uses this policy, even if it carries paint metadata.
 */
export function isViewportInputCsi(sequence: string): boolean {
  const body = sequence.slice(introducerLengthOf(sequence), -1);
  const final = sequence.at(-1);
  return (final === "h" || final === "l") && body === NEW_LINE_MODE_BODY;
}
