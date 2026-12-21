import { seatLineOf } from "./pipe-open-turn.policy.ts";
import {
  forgetReplayedTurn,
  isLedgerOpen,
  type Ledger,
  readOutput,
  type TurnUsage,
} from "./pipe-open-turn-ledger.service.ts";
import { endsTurn, isHistory, type ResultRead, readResult } from "./pipe-result.policy.ts";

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

/**
 * Reads a result against the launch's results so far and remembers a fresh one. A result that ends no turn changes
 * nothing live: history coming by again only takes back a turn that nothing but a replayed echo had opened.
 */
function admitResult(state: OutputState, line: string): ResultRead {
  const result = readResult(state.endedResults, line);
  if (result.key !== undefined) {
    state.endedResults.add(result.key);
  }
  if (isHistory(result.disposition)) {
    forgetReplayedTurn(state.reading);
  }
  return result;
}

function readChildLine(state: OutputState, observers: OutputObservers, line: string): void {
  const read = seatLineOf(line);
  // Draining a replaced program settles its ledger but cannot open a prompt or bill its successor.
  const isCurrent = state.reading === state.running;
  let result: ResultRead | undefined;
  let kind: TurnUsage["kind"] | undefined;
  if (read.kind === "result") {
    result = admitResult(state, line);
  }
  const isTaken = result === undefined || endsTurn(result.disposition);
  if (isTaken) {
    kind = readOutput(state.reading, line, read);
  }
  if (!isCurrent) {
    return;
  }
  if (isTaken) {
    observers.onCurrentLine?.(line);
  }
  if (result !== undefined) {
    observers.onResult?.(result);
  }
  if (kind !== undefined) {
    observers.onUsage?.(line, { kind, isOpen: isLedgerOpen(state.running) });
  }
}

export type { OutputObservers };
export { readChildLine };
