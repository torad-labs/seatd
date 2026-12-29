import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createScreenObserverMemory, type ScreenObserverMemory } from "./screen-observer.memory.ts";
import { createSeatKeyboardMemory, type SeatKeyboardMemory } from "./seat-keyboard.memory.ts";
import { createSubmitService, type SubmitService } from "./submit.service.ts";
import type { SubmitLimits } from "./submit.types.ts";

const MAX_CLOCK_STEPS = 100_000;
/**
 * The microtask turns a loop may take between two timers. A turn entry whose pieces each echo at once types every
 * piece without a timer, a few turns each, so the budget covers a long message; the loop stops at the first turn
 * that finds the run settled.
 */
const MICROTASK_TURNS = 2000;
const POLL_MS = 5;
/** The columns Claude Code's box leaves for its text in a terminal of 80. */
const BOX_TEXT_COLUMNS = 78;

interface RigOptions {
  readonly tui: Tui;
  readonly line?: string;
  /** Seats beside `builder-a`, each with an empty input line. */
  readonly otherSeats?: readonly SeatName[];
}

/** How the seat's TUI answers keys: the next input line, or undefined to leave it as it is. */
export type Tui = (keys: string, line: string) => string | undefined;

export interface Rig {
  readonly clock: ManualClock;
  readonly keyboard: SeatKeyboardMemory;
  readonly screen: ScreenObserverMemory;
  readonly seatInput: SeatInputGate;
  readonly service: SubmitService;
}

export const seat: SeatName = seatNamed("builder-a");
export const PASTE_START = "\u001b[200~";
export const PASTE_END = "\u001b[201~";
export const ENTER = "\r";
export const START_MS = 1000;
export const WAIT_MS = 2000;
export const limits: SubmitLimits = { waitMs: WAIT_MS, pollMs: POLL_MS };

/** A TUI that echoes a paste and empties its input on Enter. */
export const cooperative: Tui = (keys: string, line: string): string | undefined => {
  if (keys === ENTER) {
    return "";
  }
  if (keys.startsWith(PASTE_START)) {
    return line + keys.slice(PASTE_START.length, -PASTE_END.length);
  }
  return undefined;
};

/** A TUI whose input is never cleared by Enter. */
export const neverClears: Tui = (keys: string, line: string): string | undefined => {
  if (keys === ENTER) {
    return undefined;
  }
  return cooperative(keys, line);
};

/** A TUI that never shows a paste. */
export const dropsPaste: Tui = (keys: string, line: string): string | undefined => {
  if (keys.startsWith(PASTE_START)) {
    return undefined;
  }
  return cooperative(keys, line);
};

export function rig(options: RigOptions): Rig {
  const clock = createManualClock(START_MS);
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  keyboard.addSeat(seat);
  screen.show(seat, options.line ?? "");
  for (const other of options.otherSeats ?? []) {
    keyboard.addSeat(other);
    screen.show(other, "");
  }
  keyboard.onKeys((target: SeatName, keys: string): void => {
    const current = screen.readInputLine(target);
    if (!current.ok) {
      return;
    }
    const next = options.tui(keys, current.value);
    if (next !== undefined) {
      screen.show(target, next);
    }
  });
  const seatInput = createSeatInputGate();
  const service = createSubmitService({
    keyboard,
    screen,
    clock,
    limits,
    seatInput,
  });
  return { clock, keyboard, screen, seatInput, service };
}

/** Lets the submit run, moving the manual clock one timer at a time whenever it is waiting. */
export async function settle<Settled>(clock: ManualClock, pending: Promise<Settled>): Promise<Settled> {
  let outcome:
    | { readonly ok: true; readonly value: Settled }
    | { readonly ok: false; readonly error: unknown }
    | undefined;
  void pending.then(
    (value: Settled): void => {
      outcome = { ok: true, value };
    },
    (error: unknown): void => {
      outcome = { ok: false, error };
    },
  );
  const isSettled = (): boolean => outcome !== undefined;
  for (let step = 0; step < MAX_CLOCK_STEPS; step += 1) {
    for (let turn = 0; turn < MICROTASK_TURNS && !isSettled(); turn += 1) {
      await Promise.resolve();
    }
    if (outcome !== undefined) {
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    }
    if (!clock.runNextTimer()) {
      throw new Error("the submit is waiting with no timer pending");
    }
  }
  throw new Error("the submit never settled");
}

/** The rows Claude Code's box draws a line in: wrapped at a word where a row is full, the space dropped. */
export function wrappedRows(line: string): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of line.split(" ")) {
    if (row.length > 0 && row.length + 1 + word.length > BOX_TEXT_COLUMNS) {
      rows.push(row);
      row = word;
    } else if (row.length === 0) {
      row = word;
    } else {
      row = `${row} ${word}`;
    }
  }
  rows.push(row);
  return rows;
}

export function hashOf(screen: ScreenObserverMemory): number {
  const hash = screen.readHash(seat);
  if (!hash.ok) {
    throw new Error("the seat has no screen");
  }
  return hash.value;
}
