import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { isLedgerOpen, type Ledger, readOutput, type TurnUsage } from "./pipe-open-turn-ledger.service.ts";
import { endsTurn, type ResultRead, readResult } from "./pipe-result.policy.ts";

/*
 * One line of a program's output, read into the ledger of the program that wrote it (`pipe-open-turn.service.ts`).
 * Whether a result ends a turn is decided here, once, for every launch: the ledger, the open questions and the fleet
 * meter are told what was decided, in that order, and none of them decides it again or can refuse it.
 */

/** Who hears of the running program's lines. Each is told after the ledger has the line; none is asked anything. */
interface OutputObservers {
  /** Each result of the running program as it was read, for whoever bills it. */
  readonly onResult?: ((result: ResultRead) => void) | undefined;
  /** Each line of the running program the ledger took. A result that ended no turn is not one. */
  onCurrentLine?(line: string): void;
  readonly onUsage?: ((line: string, usage: TurnUsage) => void) | undefined;
}

interface OutputState {
  /** The identity of every result that ended a turn on this launch, whichever program wrote it. */
  readonly endedResults: Set<string>;
  readonly running: Ledger;
  readonly reading: Ledger;
}

/** Reads a result against the launch's results so far. False when it ends no turn: a replay, a copy, no JSON. */
function admitResult(state: OutputState, observers: OutputObservers, line: string): boolean {
  const result = readResult(state.endedResults, line);
  if (result.key !== undefined) {
    state.endedResults.add(result.key);
  }
  // A replaced program's last lines settle its own ledger and bill nothing to the program that took its place.
  if (state.reading === state.running) {
    observers.onResult?.(result);
  }
  return endsTurn(result.disposition);
}

function readChildLine(state: OutputState, observers: OutputObservers, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "result" && !admitResult(state, observers, line)) {
    return;
  }
  // Draining a replaced program settles its ledger but cannot open a prompt or bill its successor.
  const isCurrent = state.reading === state.running;
  const kind = readOutput(state.reading, line, read);
  if (isCurrent) {
    observers.onCurrentLine?.(line);
    if (kind !== undefined) {
      observers.onUsage?.(line, { kind, isOpen: isLedgerOpen(state.running) });
    }
  }
}

export type { OutputObservers };
export { readChildLine };
