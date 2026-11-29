/**
 * Key names for `sendKey`, in the tmux spelling the fleet's `key` verb took, and the bytes a keyboard
 * would send for each. A seat's terminal is a PTY, so a key is the bytes a keyboard sends and nothing
 * else.
 */

const ESCAPE = "\u001b";
const RETURN = "\r";
const DELETE_CODE = 0x7f;
const DELETE_BYTE = String.fromCodePoint(DELETE_CODE);

/** The first of the printable codes: a space. */
const FIRST_PRINTABLE_CODE = 0x20;

/** `@` and `_`, the first and last characters that have a control code: `@` is control code 0. */
const FIRST_CONTROLLABLE_CODE = 0x40;
const LAST_CONTROLLABLE_CODE = 0x5f;

/** Named keys, by lower-cased name. */
const NAMED_KEYS: ReadonlyMap<string, string> = new Map([
  ["enter", RETURN],
  ["return", RETURN],
  ["escape", ESCAPE],
  ["esc", ESCAPE],
  ["tab", "\t"],
  ["btab", `${ESCAPE}[Z`],
  ["space", " "],
  ["bspace", DELETE_BYTE],
  ["backspace", DELETE_BYTE],
  ["up", `${ESCAPE}[A`],
  ["down", `${ESCAPE}[B`],
  ["right", `${ESCAPE}[C`],
  ["left", `${ESCAPE}[D`],
  ["home", `${ESCAPE}[H`],
  ["end", `${ESCAPE}[F`],
  ["pageup", `${ESCAPE}[5~`],
  ["ppage", `${ESCAPE}[5~`],
  ["pagedown", `${ESCAPE}[6~`],
  ["npage", `${ESCAPE}[6~`],
  ["delete", `${ESCAPE}[3~`],
  ["dc", `${ESCAPE}[3~`],
]);

/**
 * A chord is `C-` or `M-` and one printable ASCII character. Nothing else is one: a terminal's control
 * codes exist only for ASCII, and a character that upper-cases to ASCII (`ß` to `SS`, `ı` to `I`) must not be
 * read as the letter it turns into.
 */
const CHORD = /^(?<modifier>[CcMm])-(?<character>[ -~])$/u;

/** The control character for `C-<character>`, an ASCII character: its code counted from that of `@`. */
function controlByte(character: string): string | undefined {
  const code = character.toUpperCase().charCodeAt(0);
  // `@` through `_` are the characters whose control codes are 0 through 31.
  if (code >= FIRST_CONTROLLABLE_CODE && code <= LAST_CONTROLLABLE_CODE) {
    return String.fromCodePoint(code - FIRST_CONTROLLABLE_CODE);
  }
  if (character === "?") {
    return DELETE_BYTE;
  }
  return undefined;
}

function isPrintableCharacter(text: string): boolean {
  const characters = [...text];
  if (characters.length !== 1) {
    return false;
  }
  const code = text.codePointAt(0) ?? 0;
  return code >= FIRST_PRINTABLE_CODE && code !== DELETE_CODE;
}

/**
 * The bytes for one key name: a single printable character, a named key (`Enter`, `Escape`, `Up`, ...),
 * `C-x` for a control character, or `M-x` for Meta, which terminals send as Escape then the character.
 * `x` in a chord is ASCII. Undefined when the name is none of those, so a typo is refused rather than typed
 * into the seat.
 */
export function keyBytes(name: string): string | undefined {
  if (isPrintableCharacter(name)) {
    return name;
  }
  const named = NAMED_KEYS.get(name.toLowerCase());
  if (named !== undefined) {
    return named;
  }
  const chord = CHORD.exec(name);
  const modifier = chord?.groups?.modifier?.toUpperCase();
  const character = chord?.groups?.character;
  if (modifier === undefined || character === undefined) {
    return undefined;
  }
  if (modifier === "C") {
    return controlByte(character);
  }
  return `${ESCAPE}${character}`;
}

/**
 * What `sendKey` writes: the key, then Enter, because the key answers a prompt. The fleet's `key` verb
 * did the same, and a key that is itself Enter is not followed by a second one.
 */
export function keystrokesFor(name: string): string | undefined {
  const bytes = keyBytes(name);
  if (bytes === undefined) {
    return undefined;
  }
  if (bytes === RETURN) {
    return bytes;
  }
  return `${bytes}${RETURN}`;
}
