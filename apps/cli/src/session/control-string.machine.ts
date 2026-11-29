import { BEL, C1_ST, ESC, isCancel, isPlainOscTitle } from "./terminal-units.policy.ts";

const READING: ControlStep = { kind: "reading" };

/** What reading one more unit of a control string asks of the sanitizer. */
export type ControlStep =
  /** Still inside the string. */
  | { readonly kind: "reading" }
  /** A finished plain-text title, which passes whole. */
  | { readonly kind: "pass"; readonly text: string }
  /** The string is dropped, with its length and never its payload, and the sanitizer then resets or discards the rest. */
  | {
      readonly kind: "block";
      readonly family: string;
      readonly length: number;
      readonly next: "reset" | "discard";
    };

/**
 * One control string being read: an OSC, DCS, APC, PM or SOS string whose introducer has arrived and whose
 * terminator has not. It keeps the string as it arrived, introducer and terminator included, so a plain
 * title can pass whole.
 */
export class ControlStringReader {
  private readonly maxLength: number;
  private family: string;
  private length: number;
  private hasEscape: boolean;
  private buffer: string;

  constructor(maxLength: number) {
    this.maxLength = maxLength;
    this.family = "";
    this.length = 0;
    this.hasEscape = false;
    this.buffer = "";
  }

  /** Starts reading a string of `family`, opened by `introducer`. */
  begin(opening: { readonly family: string; readonly introducer: string }): void {
    this.family = opening.family;
    this.length = opening.introducer.length;
    this.hasEscape = false;
    this.buffer = opening.introducer;
  }

  /** Forgets the string being read. */
  clear(): void {
    this.family = "";
    this.length = 0;
    this.hasEscape = false;
    this.buffer = "";
  }

  read(unit: string): ControlStep {
    this.length += 1;
    if (isCancel(unit)) {
      // Cancelled, not finished: the buffered string is dropped unrendered, even a plain title.
      return this.blocked("reset");
    }
    this.buffer += unit;
    if (this.endsWith(unit)) {
      if (isPlainOscTitle(this.family, this.buffer)) {
        return { kind: "pass", text: this.buffer };
      }
      return this.blocked("reset");
    }
    if (this.length > this.maxLength) {
      // Too long to keep. The rest is dropped up to the terminator, so a clipboard payload past the cap
      // is not printed as text, and the buffer stops growing.
      const step = this.blocked("discard");
      this.buffer = "";
      return step;
    }
    return READING;
  }

  /** Reads one unit of the rest of a string already dropped, and says whether it ends it. */
  skip(unit: string): boolean {
    return isCancel(unit) || this.endsWith(unit);
  }

  private blocked(next: "reset" | "discard"): ControlStep {
    return { kind: "block", family: this.family, length: this.length, next };
  }

  /** True when `unit` terminates the control string: BEL for an OSC, the C1 ST, or `ESC \` for any. */
  private endsWith(unit: string): boolean {
    if (this.family === "OSC" && unit === BEL) {
      return true;
    }
    if (unit === C1_ST) {
      return true;
    }
    if (this.hasEscape && unit === "\\") {
      return true;
    }
    // An escape carries over only to the very next character, where `\` would make it a terminator.
    this.hasEscape = unit === ESC;
    return false;
  }
}
