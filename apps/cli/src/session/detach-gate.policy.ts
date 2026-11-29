import { BracketedPasteTracker } from "./bracketed-paste.policy.ts";
import {
  CTRL_BIT,
  decodeKeyReport,
  isBetweenKeys,
  plainCharacterOf,
  splitKeys,
} from "./key-report.policy.ts";

/** The default detach key, Ctrl-A, and what a spec that names no usable key falls back to. */
const DEFAULT_PREFIX = "\x01";

/** Ctrl-A is code 1 and Ctrl-Z is code 26, so a letter's control key is its distance from "A", plus one. */
const FIRST_LETTER_CODE = "A".charCodeAt(0);

/** The C0 codes a single typed character may have to stand for a control key itself: Ctrl-A to Ctrl-_. */
const FIRST_CONTROL_CODE = 0x01;
const LAST_CONTROL_CODE = 0x1f;

/** `^A` is two characters, and `C-a` is three. */
const CARET_SPEC_LENGTH = 2;
const DASH_SPEC_LENGTH = 3;

function isCaretSpec(spec: string): boolean {
  return spec.length === CARET_SPEC_LENGTH && spec.startsWith("^");
}

function isDashSpec(spec: string): boolean {
  return spec.length === DASH_SPEC_LENGTH && (spec.startsWith("C-") || spec.startsWith("c-"));
}

/** The control key a spec names by its letter, or the default when there is no letter A to Z. */
function controlKeyOfLetter(letter: string | undefined): string {
  if (letter === undefined) {
    return DEFAULT_PREFIX;
  }
  const upper = letter.toUpperCase();
  if (upper >= "A" && upper <= "Z") {
    return String.fromCharCode(upper.charCodeAt(0) - FIRST_LETTER_CODE + 1);
  }
  return DEFAULT_PREFIX;
}

/** The letter a control key is typed with, the inverse of `controlKeyOfLetter`: Ctrl-A, code 1, is "A". */
function letterOfControlKey(key: string): string {
  return String.fromCharCode(key.charCodeAt(0) - 1 + FIRST_LETTER_CODE);
}

/** A control character typed as itself is its own key. Anything else is not a prefix. */
function controlKeyOfCharacter(character: string): string {
  const code = character.charCodeAt(0);
  if (code >= FIRST_CONTROL_CODE && code <= LAST_CONTROL_CODE) {
    return character;
  }
  return DEFAULT_PREFIX;
}

/** A control key's character: Ctrl-A, code 1, is typed on the a key, code 97, and Ctrl-[ on the [ key. */
const LETTER_KEY_OFFSET = 0x60;
const SYMBOL_KEY_OFFSET = 0x40;
const LAST_LETTER_CONTROL_CODE = 0x1a;

/** The key a control character is typed with while Ctrl is held: Ctrl-A on a, Ctrl-] on ]. */
function keyCodeOfControl(code: number): number {
  if (code <= LAST_LETTER_CONTROL_CODE) {
    return code + LETTER_KEY_OFFSET;
  }
  return code + SYMBOL_KEY_OFFSET;
}

/**
 * Whether a unit is the prefix: its character, or the press of its key that kitty or modifyOtherKeys
 * reported in its place, Ctrl held on its letter, or a key whose own code it is, such as Escape.
 */
function isPrefixUnit(unit: string, prefixChar: string): boolean {
  if (unit === prefixChar) {
    return true;
  }
  const key = decodeKeyReport(unit);
  if (key === undefined || key.event !== "press") {
    return false;
  }
  const code = prefixChar.charCodeAt(0);
  return (
    (key.modifiers === CTRL_BIT && key.code === keyCodeOfControl(code)) ||
    (key.modifiers === 0 && key.code === code)
  );
}

/** Whether a unit is a key that comes while a chord is typed and is no key of its own. */
function isBetweenKeysUnit(unit: string): boolean {
  const key = decodeKeyReport(unit);
  return key !== undefined && isBetweenKeys(key);
}

/** The detach chord as the operator types it, the prefix named by its letter: `Ctrl-A d` for the default. */
export function detachChordName(prefixChar: string): string {
  return `Ctrl-${letterOfControlKey(prefixChar)} d`;
}

export function resolveDetachPrefix(spec?: string): string {
  const trimmed = spec?.trim() ?? "";
  if (isCaretSpec(trimmed)) {
    return controlKeyOfLetter(trimmed.at(1));
  }
  if (isDashSpec(trimmed)) {
    return controlKeyOfLetter(trimmed.at(2));
  }
  if (trimmed.length === 1) {
    return controlKeyOfCharacter(trimmed);
  }
  return DEFAULT_PREFIX;
}

/**
 * How long a bare detach prefix waits for the detach key before it is typed into the seat. A person types
 * the chord as two keys, Ctrl-A let go before `d` is pressed, a few hundred milliseconds apart, and a
 * terminal on a loaded machine can deliver the second some 300 ms later than it was typed, so the wait is a
 * second. The legacy's 50 ms (`attach/Attach.kt:322-329`) caught only the two keys rolled as one motion. A
 * program inside the seat that uses the prefix itself gets it at once when another key follows it, and a
 * second later when none does. A slower chord degrades safely: the prefix reaches the seat and `d` is a
 * plain key.
 */
export const DETACH_PREFIX_WAIT_MS = 1000;

export interface GateResult {
  readonly forwarded: string;
  readonly shouldDetach: boolean;
}

/**
 * Reads the operator's keys for the detach chord and passes on everything else as it was typed. A key is
 * read as its character or as the key report a program in the seat asked the terminal for
 * (`key-report.policy.ts`), and a held prefix goes on in the form it came in, so the seat gets the key
 * report it asked for.
 */
export class DetachGate {
  private readonly prefixChar: string;
  /** The prefix as the terminal sent it, with the releases that came after it, while it waits for its key. */
  private held: string | undefined;
  private isClosed: boolean;
  private isCopyMode: boolean;
  private readonly paste = new BracketedPasteTracker();
  private readonly onCopyMode: ((isActive: boolean) => void) | undefined;

  constructor(prefixChar: string, onCopyMode?: (isActive: boolean) => void) {
    this.onCopyMode = onCopyMode;
    this.isCopyMode = false;
    this.prefixChar = prefixChar;
    this.held = undefined;
    this.isClosed = false;
  }

  accept(segment: string): GateResult {
    if (this.isClosed) {
      return { forwarded: "", shouldDetach: false };
    }
    let forwarded = "";
    for (const unit of splitKeys(segment)) {
      forwarded += this.readUnit(unit);
      if (this.isClosed) {
        return { forwarded, shouldDetach: true };
      }
    }
    return { forwarded, shouldDetach: false };
  }

  private literal(text: string): string {
    if (this.isCopyMode) {
      return "";
    }
    return text;
  }

  /** Whether a unit is pasted text or a paste's framing. Each of its characters moves the paste tracker. */
  private isPasted(unit: string): boolean {
    let isPasted = false;
    for (const character of unit) {
      isPasted = this.paste.accept(character) || isPasted;
    }
    return isPasted;
  }

  private readUnit(unit: string): string {
    if (this.isPasted(unit)) {
      return this.flushPending() + this.literal(unit);
    }
    if (this.held !== undefined) {
      return this.afterPrefix(this.held, unit);
    }
    if (isPrefixUnit(unit, this.prefixChar)) {
      this.held = unit;
      return "";
    }
    return this.literal(unit);
  }

  private afterPrefix(held: string, unit: string): string {
    if (isBetweenKeysUnit(unit)) {
      this.held = held + unit;
      return "";
    }
    this.held = undefined;
    const character = plainCharacterOf(unit);
    if (character === "d") {
      this.isClosed = true;
      return "";
    }
    if (this.onCopyMode !== undefined && (character === "[" || (this.isCopyMode && character === "]"))) {
      this.isCopyMode = character === "[";
      this.onCopyMode(this.isCopyMode);
      return "";
    }
    if (isPrefixUnit(unit, this.prefixChar)) {
      return this.literal(unit);
    }
    return this.literal(held + unit);
  }

  flushPending(): string {
    const { held } = this;
    if (held === undefined || this.isClosed) {
      return "";
    }
    this.held = undefined;
    return this.literal(held);
  }

  get hasPendingPrefix(): boolean {
    return this.held !== undefined;
  }

  close(): void {
    this.isClosed = true;
    this.held = undefined;
  }
}
