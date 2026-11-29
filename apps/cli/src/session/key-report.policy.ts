/**
 * The keys in one read from the operator's keyboard, as the detach gate reads them. A terminal types most
 * keys as their characters, until a program in the seat asks for the kitty keyboard protocol or xterm's
 * modifyOtherKeys. From then on it reports a key it can no longer type plainly as a CSI sequence naming the
 * key and its modifiers. Claude Code asks for kitty's, so Warp sends Ctrl-A as `ESC [ 97 ; 5 u`. Under
 * modifyOtherKeys it is `ESC [ 27 ; 5 ; 97 ~`.
 */

const ESC = "\u001b";
const CSI = `${ESC}[`;
/** A CSI's parameter and intermediate bytes run from `0x20` to `0x3F`, and one byte from `0x40` to `0x7E` ends it. */
const CSI_BODY_FIRST_CODE = 0x20;
const CSI_FINAL_FIRST_CODE = 0x40;
const CSI_FINAL_LAST_CODE = 0x7e;
/** kitty: `CSI code[:alternates] [; modifiers[:event] [; text]] u`. */
const KITTY_KEY = /^(?<code>\d+)(?::\d*)*(?:;(?<modifiers>\d*)(?::(?<event>\d+))?(?:;[\d:]*)?)?u$/u;
/** xterm's modifyOtherKeys: `CSI 27 ; modifiers ; code ~`. */
const MODIFY_OTHER_KEYS = /^27;(?<modifiers>\d+);(?<code>\d+)~$/u;
/** Both send the modifiers held as one more than the sum of their bits. */
const NO_MODIFIERS = 1;
const DECIMAL = 10;
/**
 * Caps Lock, 64, and Num Lock, 128, are the two highest modifier bits, which kitty adds to a key typed
 * while they are on. The bits below the first of them are the modifiers held.
 */
const FIRST_LOCK_BIT = 64;
/** kitty's event types: a press, a press repeated while held, and a release. */
const KEY_EVENTS = ["press", "repeat", "release"] as const;
/** kitty's codes for the modifier keys pressed alone, Left Shift to Right Meta. */
const FIRST_MODIFIER_KEY = 57_441;
const LAST_MODIFIER_KEY = 57_452;
/** kitty reports the keys that type no character, arrows and modifiers among them, with codes from here up. */
const FIRST_FUNCTIONAL_KEY = 57_344;

function isCsiFinal(code: number): boolean {
  return code >= CSI_FINAL_FIRST_CODE && code <= CSI_FINAL_LAST_CODE;
}

function isCsiBody(code: number): boolean {
  return code >= CSI_BODY_FIRST_CODE && code < CSI_FINAL_FIRST_CODE;
}

/** The length of the CSI sequence `segment` holds from `start`, or 0 when none ends there. */
function csiLengthAt(segment: string, start: number): number {
  if (!segment.startsWith(CSI, start)) {
    return 0;
  }
  for (let index = start + CSI.length; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (isCsiFinal(code)) {
      return index + 1 - start;
    }
    if (!isCsiBody(code)) {
      return 0;
    }
  }
  return 0;
}

function eventOf(field: string | undefined): KeyEvent | undefined {
  if (field === undefined) {
    return "press";
  }
  return KEY_EVENTS[Number.parseInt(field, DECIMAL) - 1];
}

function keyOf(fields: {
  readonly code: string | undefined;
  readonly modifiers: string | undefined;
  readonly event: KeyEvent | undefined;
}): KeyReport | undefined {
  if (fields.code === undefined || fields.event === undefined) {
    return undefined;
  }
  let sent = NO_MODIFIERS;
  if (fields.modifiers !== undefined && fields.modifiers !== "") {
    sent = Number.parseInt(fields.modifiers, DECIMAL);
  }
  const modifiers = (sent - NO_MODIFIERS) % FIRST_LOCK_BIT;
  return { code: Number.parseInt(fields.code, DECIMAL), modifiers, event: fields.event };
}

type KeyEvent = (typeof KEY_EVENTS)[number];

/** A key as the terminal reported it: its code, the modifiers held without the lock keys, and the event. */
interface KeyReport {
  /** The code point of the key's unshifted character, or kitty's code for a key that types none. */
  readonly code: number;
  readonly modifiers: number;
  readonly event: KeyEvent;
}

/** kitty's and xterm's modifier bit for Ctrl. */
export const CTRL_BIT = 4;

/**
 * Splits a read into the units the gate reads: each CSI sequence complete within it as one unit, since a key
 * report is one key, and every other code point alone. A sequence the read ends inside is left as its code
 * points: a terminal writes a key's report whole, and a bare Escape at the end of a read is never held.
 */
export function splitKeys(segment: string): string[] {
  const units: string[] = [];
  let index = 0;
  while (index < segment.length) {
    const length = csiLengthAt(segment, index);
    if (length > 0) {
      units.push(segment.slice(index, index + length));
      index += length;
    } else {
      const codePoint = segment.codePointAt(index) ?? 0;
      const character = String.fromCodePoint(codePoint);
      units.push(character);
      index += character.length;
    }
  }
  return units;
}

/** The key a unit reports, when it is a kitty or modifyOtherKeys key report. */
export function decodeKeyReport(unit: string): KeyReport | undefined {
  if (!unit.startsWith(CSI)) {
    return undefined;
  }
  const body = unit.slice(CSI.length);
  const kitty = KITTY_KEY.exec(body)?.groups;
  if (kitty !== undefined) {
    return keyOf({ code: kitty.code, modifiers: kitty.modifiers, event: eventOf(kitty.event) });
  }
  const other = MODIFY_OTHER_KEYS.exec(body)?.groups;
  if (other !== undefined) {
    return keyOf({ code: other.code, modifiers: other.modifiers, event: "press" });
  }
  return undefined;
}

/**
 * Whether a report is one that comes while a chord is typed and is no key of its own: a key let go, or a
 * modifier pressed alone, which kitty reports once a program asks for every key as a report.
 */
export function isBetweenKeys(key: KeyReport): boolean {
  return key.event === "release" || (key.code >= FIRST_MODIFIER_KEY && key.code <= LAST_MODIFIER_KEY);
}

/** The character a unit types with no modifier held: the unit itself, or the key a report names. */
export function plainCharacterOf(unit: string): string | undefined {
  const key = decodeKeyReport(unit);
  if (key === undefined) {
    if (unit.startsWith(CSI)) {
      return undefined;
    }
    return unit;
  }
  if (key.event !== "press" || key.modifiers !== 0 || key.code >= FIRST_FUNCTIONAL_KEY) {
    return undefined;
  }
  return String.fromCodePoint(key.code);
}
