import type { SeatName } from "./seat-name.ts";

/**
 * A seat's input line has one writer at a time. A closed-loop submit clears the line, pastes, and presses Enter
 * until it sees the line clear, reading each keystroke's echo as its own; a second writer in the middle makes
 * every loop read the other's echo (15-fleet-commands.md §6 lets many host connections write to one seat).
 * Whatever types for a long stretch runs inside `exclusive`, and the next writer to that seat starts when it ends.
 *
 * The daemon builds one gate and hands it to every writer: the messaging pump, the submit verb's loop, and the
 * seat service's `write` behind the write and sendKey verbs and the wake turn. Each path takes its turn at exactly
 * one level. Code already inside a turn types through the turnless path below it, because asking for the same
 * seat's turn again from inside it would wait on itself forever.
 */
export interface SeatInputGate {
  /** Runs `run` once every earlier turn for this seat has settled, however it settled. Other seats do not wait. */
  exclusive<Outcome>(seat: SeatName, run: () => Promise<Outcome>): Promise<Outcome>;
  /**
   * Types one synchronous write in the seat's turn. One write cannot be split, so it only waits for the turns
   * already asked for: with none it types at once, otherwise right after them and before any turn asked for later.
   * It never waits on anything itself, so it is safe to call from inside a turn, where it lands after that turn.
   */
  typeInTurn(seat: SeatName, type: () => void): TypedInTurn;
}

/** Where a write landed: typed at once, or queued behind earlier turns with the promise of its typing. */
export type TypedInTurn =
  | { readonly kind: "typed" }
  | {
      readonly kind: "queued";
      /** Settles once the write has run in its turn; it rejects with whatever `type` threw. */
      readonly typed: Promise<void>;
    };

export function createSeatInputGate(): SeatInputGate {
  // The settled-or-not tail of each seat's line of turns. A seat with nothing running or waiting has no entry.
  const tails = new Map<SeatName, Promise<unknown>>();

  function exclusive<Outcome>(seat: SeatName, run: () => Promise<Outcome>): Promise<Outcome> {
    const before = tails.get(seat) ?? Promise.resolve();
    let release = (): void => undefined;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(seat, tail);
    return before.then(async () => {
      try {
        return await run();
      } finally {
        if (tails.get(seat) === tail) {
          tails.delete(seat);
        }
        release();
      }
    });
  }

  function typeInTurn(seat: SeatName, type: () => void): TypedInTurn {
    if (!tails.has(seat)) {
      type();
      return { kind: "typed" };
    }
    const typed = exclusive(seat, () => {
      type();
      return Promise.resolve();
    });
    return { kind: "queued", typed };
  }

  return { exclusive, typeInTurn };
}
