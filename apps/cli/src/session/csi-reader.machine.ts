import {
  C1_CSI,
  ESC,
  isC1,
  isCsiAbort,
  isCsiFinal,
  isCsiParameter,
  PRIVATE_MARKER,
} from "./terminal-units.policy.ts";

const READING: CsiStep = { kind: "reading" };

/** What reading one more unit of a CSI asks of the sanitizer. */
type CsiStep =
  /** Still inside the sequence. */
  | { readonly kind: "reading" }
  /** The sequence finished whole: introducer, parameters and final byte, for the allowlist to judge. */
  | { readonly kind: "finished"; readonly sequence: string }
  /**
   * The sequence is dropped, with its length and never its payload. `next` says what follows: the rest of it up to
   * its final byte is skipped (`discard`), or it is over and the sanitizer reads on as text (`text`), handing back
   * `retry`, the unit that aborted it, when that unit opens a sequence of its own.
   */
  | {
      readonly kind: "dropped";
      readonly length: number;
      readonly next: "discard" | "text";
      readonly retry: string | undefined;
    };

/** The unit that aborted a sequence, when it opens one of its own and must be read again as text. */
function retryOf(unit: string): string | undefined {
  if (unit === ESC || isC1(unit)) {
    return unit;
  }
  return undefined;
}

/** A dropped sequence's step. */
function droppedStep(step: Omit<Extract<CsiStep, { readonly kind: "dropped" }>, "kind">): CsiStep {
  return { kind: "dropped", ...step };
}

/**
 * One CSI being read, from its introducer (`ESC [` or C1 CSI) to its final byte. It keeps parameters and a leading
 * private marker; past `maxLength` units, or at an intermediate or a second marker, it is not a visual sequence and
 * is dropped, the rest of it skipped up to its final byte so no tail of it prints as text. A finished or dropped
 * sequence stays in the buffer until the sanitizer has reported it and calls `clear`, so a report that renders again
 * sees the sequence as it stood.
 */
class CsiReader {
  private readonly maxLength: number;
  private sequence: string;

  constructor(maxLength: number) {
    this.maxLength = maxLength;
    this.sequence = "";
  }

  /** Starts reading a CSI opened by `introducer`. */
  begin(introducer: string): void {
    this.sequence = introducer;
  }

  /** Forgets the sequence being read. */
  clear(): void {
    this.sequence = "";
  }

  read(unit: string): CsiStep {
    if (isCsiFinal(unit)) {
      return { kind: "finished", sequence: this.sequence + unit };
    }
    if (isCsiParameter(unit) || (unit === PRIVATE_MARKER && this.isAtStart())) {
      this.sequence += unit;
      if (this.sequence.length > this.maxLength) {
        // Too long to be a visual sequence. Its remaining digits and final byte are dropped, not printed.
        return droppedStep({ length: this.sequence.length, next: "discard", retry: undefined });
      }
      return READING;
    }
    if (isCsiAbort(unit)) {
      return droppedStep({ length: this.sequence.length + 1, next: "text", retry: retryOf(unit) });
    }
    // Another private marker, or an intermediate: the sequence is not a visual one, so the rest of it is skipped.
    return droppedStep({ length: this.sequence.length + 1, next: "discard", retry: undefined });
  }

  /** True while nothing but the introducer has arrived, the one place a private marker stands. */
  private isAtStart(): boolean {
    return this.sequence === `${ESC}[` || this.sequence === C1_CSI;
  }
}

/**
 * Skips one unit of a dropped CSI's rest. Answers whether the rest is over, and the unit to read again as text when an
 * abort that opens a sequence of its own ended it.
 */
function skipCsiRest(unit: string): { readonly isOver: boolean; readonly retry: string | undefined } {
  if (isCsiFinal(unit)) {
    return { isOver: true, retry: undefined };
  }
  if (isCsiAbort(unit)) {
    return { isOver: true, retry: retryOf(unit) };
  }
  return { isOver: false, retry: undefined };
}

export type { CsiStep };
export { CsiReader, skipCsiRest };
