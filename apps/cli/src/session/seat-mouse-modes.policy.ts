/**
 * The mouse in an attached seat works as it would with the seat's program running in the person's own
 * terminal. The client turns no mouse mode on itself and rewrites no report: the program's own mode
 * switches reach the terminal with the rest of its output (and through `--safe`, whose allowlist passes
 * them), so the terminal reports the mouse in the program's tracking mode and encoding, at the cell under
 * the pointer, and the reports go to the seat as typed bytes. With no tracking on, a plain drag selects
 * text in the terminal and the wheel scrolls its scrollback.
 *
 * One mode differs between a terminal and a program's view of it: alternate scroll (1007), with which a
 * terminal in the alternate screen and without tracking turns each wheel step into an arrow key. Many
 * terminals have it on by default, so a program that never asked for it would receive arrows it did not
 * expect: a shell walks its history and an agent moves its cursor. The daemon's screen keeps it off until
 * the program turns it on (`vendor/rio-vt/PATCHES.md`), and this client turns it off in the terminal
 * whenever the terminal is back at its own default: when the attach begins, before anything of the seat's
 * is drawn, and after the seat's output fully resets the terminal (RIS).
 *
 * The client also reads which tracking and encoding the seat's output left on, so local copy mode, which
 * turns tracking off for the terminal's own selection, can hand the mouse back to the program as it was.
 */

const ESC = "\u001b";
const CSI = `${ESC}[`;
/** How a private mode switch starts: `CSI ?`. */
const PRIVATE_PREFIX = `${CSI}?`;
/** A full reset (RIS): `ESC c`. */
const FULL_RESET = `${ESC}c`;
/** Longer than any mode switch a program writes; a longer candidate is not one. */
const MAX_SEQUENCE_LENGTH = 64;

const X10_TRACKING = 9;
const NORMAL_TRACKING = 1000;
const BUTTON_EVENT_TRACKING = 1002;
const ANY_EVENT_TRACKING = 1003;
const UTF8_ENCODING = 1005;
const SGR_ENCODING = 1006;
const URXVT_ENCODING = 1015;
const ALTERNATE_SCROLL = 1007;
/** No tracking, or the legacy encoding. */
const NONE = 0;

/** Setting one tracking mode replaces the others. */
const TRACKING_MODES: ReadonlySet<number> = new Set([
  X10_TRACKING,
  NORMAL_TRACKING,
  BUTTON_EVENT_TRACKING,
  ANY_EVENT_TRACKING,
]);
/** Setting one coordinate encoding replaces the others. */
const ENCODING_MODES: ReadonlySet<number> = new Set([UTF8_ENCODING, SGR_ENCODING, URXVT_ENCODING]);

function isParameter(unit: string): boolean {
  return (unit >= "0" && unit <= "9") || unit === ";";
}

/**
 * Every mouse mode a program may have turned on, so the terminal selects and scrolls by itself: SGR, urxvt
 * and UTF-8 coordinates, then any-event, button-event, normal and X10 tracking (`attach/Cli.kt:78-82`).
 * Local copy mode writes it, and so does the terminal restore (`terminal-restore.policy.ts`).
 */
export const MOUSE_MODES_OFF = `${CSI}?1006l${CSI}?1015l${CSI}?1005l${CSI}?1003l${CSI}?1002l${CSI}?1000l${CSI}?9l`;
/** Alternate scroll off, for a terminal whose default turns wheel steps into arrows. */
export const ALTERNATE_SCROLL_OFF = `${CSI}?1007l`;

/** Reads the mouse modes the seat's output puts the terminal in, a sequence split across chunks included. */
export class SeatMouseModes {
  #tracking = NONE;
  #encoding = NONE;
  /** True while the terminal's alternate scroll is its own default, which the seat never chose. */
  #isScrollAtTerminalDefault: boolean;
  /** The mode switch or reset being read, from its `ESC`; empty between sequences. */
  #sequence = "";

  constructor() {
    this.#isScrollAtTerminalDefault = true;
  }

  /** One chunk of the seat's output, as it was written to the terminal. */
  accept(text: string): void {
    let index = this.nextUnit(text, -1);
    while (index >= 0 && index < text.length) {
      this.read(text.charAt(index));
      index = this.nextUnit(text, index);
    }
  }

  /**
   * What the terminal must be sent after the output it was just given: alternate scroll off, while the
   * terminal holds its own default, so a wheel step becomes an arrow only for a program that asked.
   */
  takeCorrection(): string {
    if (this.#isScrollAtTerminalDefault) {
      this.#isScrollAtTerminalDefault = false;
      return ALTERNATE_SCROLL_OFF;
    }
    return "";
  }

  /** The tracking and encoding the seat left on, as setters that first turn every other one off. */
  restore(): string {
    let setters = MOUSE_MODES_OFF;
    if (this.#tracking !== NONE) {
      setters += `${CSI}?${this.#tracking}h`;
    }
    if (this.#encoding !== NONE) {
      setters += `${CSI}?${this.#encoding}h`;
    }
    return setters;
  }

  /** Inside a sequence every unit is read; between sequences only the next `ESC` can start one. */
  private nextUnit(text: string, index: number): number {
    if (this.#sequence.length > 0) {
      return index + 1;
    }
    return text.indexOf(ESC, index + 1);
  }

  private read(unit: string): void {
    if (unit === ESC) {
      this.#sequence = ESC;
      return;
    }
    this.#sequence += unit;
    const sequence = this.#sequence;
    if (sequence === FULL_RESET) {
      this.#sequence = "";
      this.reset();
      return;
    }
    if (PRIVATE_PREFIX.startsWith(sequence)) {
      return;
    }
    if (!sequence.startsWith(PRIVATE_PREFIX) || sequence.length > MAX_SEQUENCE_LENGTH) {
      this.#sequence = "";
      return;
    }
    if (isParameter(unit)) {
      return;
    }
    this.#sequence = "";
    if (unit === "h" || unit === "l") {
      for (const field of sequence.slice(PRIVATE_PREFIX.length, -1).split(";")) {
        this.apply(Number(field), unit === "h");
      }
    }
  }

  private reset(): void {
    this.#tracking = NONE;
    this.#encoding = NONE;
    this.#isScrollAtTerminalDefault = true;
  }

  private apply(mode: number, isSet: boolean): void {
    if (TRACKING_MODES.has(mode)) {
      // Resetting any tracking mode turns tracking off, as in xterm.
      this.#tracking = NONE;
      if (isSet) {
        this.#tracking = mode;
      }
    } else if (ENCODING_MODES.has(mode)) {
      if (isSet) {
        this.#encoding = mode;
      } else if (this.#encoding === mode) {
        this.#encoding = NONE;
      }
    } else if (mode === ALTERNATE_SCROLL) {
      this.#isScrollAtTerminalDefault = false;
    }
  }
}
