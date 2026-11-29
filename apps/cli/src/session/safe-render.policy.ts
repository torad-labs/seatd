/**
 * `--safe`: the lexical sanitizer for a hostile or untrusted seat's output, ported from the legacy
 * `SafeRenderParser` (`attach/Attach.kt:398-657`). It is not a terminal emulator. It passes a small
 * allowlist: text, SGR, cursor motion, erase and scroll, cursor visibility and paste framing, the modes that
 * decide what the mouse does (cursor keys, the alternate screen, mouse tracking and its encodings, alternate
 * scroll), so the mouse works as with the program in the person's own terminal, plus a plain-text window title,
 * and drops every other control sequence before it reaches the operator's terminal:
 * clipboard writes (OSC 52), hyperlinks, device queries and reports, other mode switches, character set
 * designations, DCS, APC, PM and SOS strings.
 *
 * A private mode switch that names modes outside the allowlist passes the modes the allowlist names, as a
 * terminal keeps the modes it knows from a switch it partly understands, so `CSI ? 1004 ; 1002 ; 1006 h`
 * still turns tracking on. The resets of focus reporting, newline mode and the application keypad ask the
 * terminal for nothing and pass everywhere, so the daemon's mode checkpoint, which a `--safe` attach asks for
 * as every interactive attach does, reaches the terminal whole for a seat that left those modes off.
 *
 * A full reset (`ESC c`) is stood in for by the resets of every mode the allowlist passes (`SAFE_FULL_RESET`),
 * so a program that resets its terminal leaves the person's with no mouse reporting, as it would directly.
 *
 * Any other sequence is dropped whole. One that runs past its cap is not cut off there: the rest of it is dropped
 * up to its final byte or terminator, so no tail of a hostile payload reaches the terminal as text.
 * CAN and SUB cancel whatever sequence is open, as they do in the daemon's own parser (rio-vt), and are
 * dropped with it: a control string they cancel never prints, however long it had grown, and the text
 * after them is read fresh.
 *
 * It reads one UTF-16 code unit at a time, as the legacy read one `Char`, and keeps its state across
 * chunks, so a sequence split between two output events is judged whole.
 * Generated viewport paints additionally restore the finite canonical input-mode vocabulary. The output
 * pump supplies that scope from paint boundaries; ordinary output retains the raw allowlist above.
 */

import { ControlStringReader } from "./control-string.machine.ts";
import { CsiReader, skipCsiRest } from "./csi-reader.machine.ts";
import {
  C1_CONTROL_FAMILIES,
  C1_CSI,
  ESC,
  ESC_CONTROL_FAMILIES,
  isAllowedCsi,
  isAllowedText,
  isC1,
  isEscapeFinal,
  isEscapeIntermediate,
  isViewportInputCsi,
  MAX_CONTROL_LENGTH,
  MAX_CSI_LENGTH,
  passedEscape,
  privateModeSwitch,
} from "./terminal-units.policy.ts";

type ParserState =
  | "text"
  | "escape"
  | "escape-intermediate"
  | "csi"
  | "csi-discard"
  | "control-string"
  | "control-discard";

const ignoreBlocked = (): void => undefined;

export interface SafeRenderOptions {
  /**
   * False passes every chunk through untouched: the default attach. Unlike tmux, which answers a program's terminal
   * queries itself, a raw attach hands them, and a replayed clipboard write, to the operator's own terminal.
   */
  readonly isSafe: boolean;
  /** The longest CSI kept before it is dropped as hostile, with the rest of it up to its final byte. */
  readonly maxCsiLength?: number;
  /** The longest control string kept before it is dropped unrendered, with the rest of it up to its terminator. */
  readonly maxControlLength?: number;
  /**
   * Told once per family the first time one is dropped, with the dropped sequence's length and never
   * its payload: a clipboard write must not reach a log either.
   */
  onBlocked?(family: string, length: number): void;
}

export class SafeRenderParser {
  private readonly isSafe: boolean;
  private readonly csi: CsiReader;
  private readonly control: ControlStringReader;
  private readonly onBlocked: (family: string, length: number) => void;
  private readonly reportedFamilies = new Set<string>();
  private state: ParserState = "text";
  /** The units of an `ESC` sequence with intermediates so far, for the length its drop reports. */
  private escapeLength = 0;
  private isViewportPaint: boolean;

  constructor(options: SafeRenderOptions) {
    this.isSafe = options.isSafe;
    this.isViewportPaint = false;
    this.csi = new CsiReader(options.maxCsiLength ?? MAX_CSI_LENGTH);
    this.control = new ControlStringReader(options.maxControlLength ?? MAX_CONTROL_LENGTH);
    this.onBlocked = options.onBlocked ?? ignoreBlocked;
  }

  /** The part of `chunk` that may reach the terminal. An unfinished sequence waits for the next chunk. */
  render(chunk: string, options: { readonly isViewportPaint?: boolean } = {}): string {
    if (!this.isSafe) {
      return chunk;
    }
    this.isViewportPaint = options.isViewportPaint === true;
    const output: string[] = [];
    for (let index = 0; index < chunk.length; index += 1) {
      this.consume(chunk.charAt(index), output);
    }
    return output.join("");
  }

  /**
   * Drops an unfinished sequence. Called when the stream skipped ahead, so the bytes that follow are
   * read fresh rather than as the tail of a sequence whose middle never arrived.
   */
  reset(): void {
    this.state = "text";
    this.csi.clear();
    this.escapeLength = 0;
    this.control.clear();
  }

  private consume(unit: string, output: string[]): void {
    switch (this.state) {
      case "text":
        this.consumeText(unit, output);
        return;
      case "escape":
        this.consumeEscape(unit, output);
        return;
      case "escape-intermediate":
        this.consumeEscapeIntermediate(unit, output);
        return;
      case "csi":
        this.consumeCsi(unit, output);
        return;
      case "csi-discard":
        this.consumeDiscardedCsi(unit, output);
        return;
      case "control-string":
        this.consumeControlString(unit, output);
        return;
      case "control-discard":
        this.consumeDiscardedControlString(unit);
        return;
      default: {
        const unreachable: never = this.state;
        throw new Error(`the sanitizer is in a state this build does not know: ${String(unreachable)}`);
      }
    }
  }

  private consumeText(unit: string, output: string[]): void {
    if (unit === ESC) {
      this.state = "escape";
      return;
    }
    if (unit === C1_CSI) {
      this.beginCsi(unit);
      return;
    }
    const family = C1_CONTROL_FAMILIES.get(unit);
    if (family !== undefined) {
      this.beginControlString({ family, introducer: unit });
      return;
    }
    if (isAllowedText(unit)) {
      output.push(unit);
    } else if (isC1(unit)) {
      this.block("C1", 1);
    }
  }

  private consumeEscape(unit: string, output: string[]): void {
    if (unit === "[") {
      this.beginCsi(`${ESC}[`);
      return;
    }
    const family = ESC_CONTROL_FAMILIES.get(unit);
    if (family !== undefined) {
      this.beginControlString({ family, introducer: `${ESC}${unit}` });
      return;
    }
    const passed = passedEscape(unit, this.isViewportPaint);
    if (passed !== undefined) {
      output.push(passed);
      this.state = "text";
      return;
    }
    if (unit === ESC) {
      this.block("ESC", 1);
      this.state = "escape";
      return;
    }
    if (isEscapeIntermediate(unit)) {
      this.escapeLength = 2;
      this.state = "escape-intermediate";
      return;
    }
    this.block("ESC", 2);
    this.state = "text";
    if (isC1(unit)) {
      this.consumeText(unit, output);
    }
  }

  /**
   * An `ESC` sequence with intermediates, such as the character set designations `ESC ( B` and `ESC ( 0`
   * that ncurses writes at every attribute reset. It runs to its final byte and is dropped whole, so the
   * final byte never prints as text. Any other unit cannot belong to it: the sequence ends there, and the
   * unit is judged as ordinary output, so an `ESC` or a C1 byte that follows still opens its own sequence.
   */
  private consumeEscapeIntermediate(unit: string, output: string[]): void {
    if (isEscapeIntermediate(unit)) {
      this.escapeLength += 1;
      return;
    }
    const isComplete = isEscapeFinal(unit);
    if (isComplete) {
      this.block("ESC", this.escapeLength + 1);
    } else {
      this.block("ESC", this.escapeLength);
    }
    this.state = "text";
    this.escapeLength = 0;
    if (!isComplete) {
      this.consumeText(unit, output);
    }
  }

  /** A mode switch passes the modes the allowlist names; any other sequence passes or is dropped whole. */
  private finishCsi(sequence: string, output: string[]): void {
    const modeSwitch = privateModeSwitch(sequence, this.isViewportPaint);
    if (modeSwitch !== undefined) {
      output.push(modeSwitch.passed);
      if (!modeSwitch.isWhole) {
        this.block("CSI", sequence.length);
      }
    } else if (isAllowedCsi(sequence) || (this.isViewportPaint && isViewportInputCsi(sequence))) {
      output.push(sequence);
    } else {
      this.block("CSI", sequence.length);
    }
  }

  private beginCsi(introducer: string): void {
    this.csi.begin(introducer);
    this.state = "csi";
  }

  private consumeCsi(unit: string, output: string[]): void {
    const step = this.csi.read(unit);
    if (step.kind === "finished") {
      this.finishCsi(step.sequence, output);
      this.state = "text";
      this.csi.clear();
    } else if (step.kind === "dropped") {
      this.block("CSI", step.length);
      this.state = "text";
      if (step.next === "discard") {
        this.state = "csi-discard";
      }
      this.csi.clear();
      this.retry(step.retry, output);
    }
  }

  private consumeDiscardedCsi(unit: string, output: string[]): void {
    const skipped = skipCsiRest(unit);
    if (skipped.isOver) {
      this.state = "text";
      this.retry(skipped.retry, output);
    }
  }

  /** Reads again as text a unit that ended a sequence by opening one of its own. */
  private retry(unit: string | undefined, output: string[]): void {
    if (unit !== undefined) {
      this.consumeText(unit, output);
    }
  }

  private beginControlString(opening: { readonly family: string; readonly introducer: string }): void {
    this.control.begin(opening);
    this.state = "control-string";
  }

  private consumeControlString(unit: string, output: string[]): void {
    const step = this.control.read(unit);
    if (step.kind === "pass") {
      output.push(step.text);
      this.reset();
    } else if (step.kind === "block") {
      this.block(step.family, step.length);
      if (step.next === "reset") {
        this.reset();
      } else {
        this.state = "control-discard";
      }
    }
  }

  private consumeDiscardedControlString(unit: string): void {
    if (this.control.skip(unit)) {
      this.reset();
    }
  }

  private block(family: string, length: number): void {
    if (this.reportedFamilies.has(family)) {
      return;
    }
    this.reportedFamilies.add(family);
    this.onBlocked(family, length);
  }
}
