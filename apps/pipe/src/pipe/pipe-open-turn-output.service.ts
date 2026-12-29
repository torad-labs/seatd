import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { type SeatFrame, type SeatLine, seatLineOfFrame } from "./pipe-open-turn.policy.ts";
import { isLedgerOpen, type Ledger } from "./pipe-open-turn-inputs.service.ts";
import { forgetReplayedTurn, readOutput } from "./pipe-open-turn-ledger.service.ts";
import { endsTurn, isHistory, type ResultRead, readResultFrame } from "./pipe-result.policy.ts";

/*
 * One line of a program's output, decoded once and read into the ledger of the program that wrote it
 * (`pipe-open-turn.service.ts`). Whether a result ends a turn is decided here, once, for every launch: the ledger and
 * the open questions are told what was decided, in that order, and neither decides it again or can refuse it.
 */

/** A child stdout line decoded and classified once for every observer on the pipe. */
interface DecodedChildLine {
  readonly read: SeatLine;
  readonly frame: SeatFrame;
}

/** Who hears of the running program's lines. Each is told after the ledger has the line; none is asked anything. */
interface OutputObservers {
  /** Each line of the running program the ledger took. A result that ended no turn is not one. */
  onCurrentLine?(line: string, decoded?: DecodedChildLine): void;
  /** Whether a turn is open, each time a line may have changed it. */
  readonly onTurn?: ((isOpen: boolean) => void) | undefined;
}

interface OutputState {
  /** The identity of every result that ended a turn on this launch, whichever program wrote it. */
  readonly endedResults: Set<string>;
  /** The identity of every echo seen on this launch, whichever program showed it. */
  readonly shownEchoes: Set<string>;
  readonly running: Ledger;
  readonly reading: Ledger;
  /** Told the uuid of each message the running program says it began. */
  readonly onMessageBegun: ((uuid: string) => void) | undefined;
}

/** Reads a result against the launch's results so far and remembers a fresh one. */
function admitResult(state: OutputState, frame: SeatFrame): ResultRead {
  const result = readResultFrame(state.endedResults, frame);
  if (result.key !== undefined) {
    state.endedResults.add(result.key);
  }
  return result;
}

/**
 * A result that ends no turn changes nothing that runs. History coming by again only takes back a turn that nothing
 * but echoes the launch had already seen opened, and whoever keeps the open state is told it is not open after all.
 */
function readSpentResult(state: OutputState, observers: OutputObservers, result: ResultRead): void {
  const isCurrent = state.reading === state.running;
  const isTakenBack = isHistory(result.disposition) && forgetReplayedTurn(state.reading);
  if (isCurrent && isTakenBack) {
    observers.onTurn?.(isLedgerOpen(state.running));
  }
}

function readChildLine(state: OutputState, observers: OutputObservers, line: string): void {
  const frame = parseJsonRecordLine(line);
  if (frame === undefined) {
    return;
  }
  const read = seatLineOfFrame(frame);
  if (read.kind === "result") {
    const result = admitResult(state, frame);
    if (!endsTurn(result.disposition)) {
      readSpentResult(state, observers, result);
      return;
    }
  }
  const isTurnTold = readOutput(state.reading, frame, read, state.shownEchoes);
  // Draining a replaced program settles its ledger but cannot open a prompt or bill its successor.
  if (state.reading !== state.running) {
    return;
  }
  // Another message's result leaves the running turn open, and what was asked in it.
  if (!(read.kind === "result" && state.running.isTurnStarted)) {
    observers.onCurrentLine?.(line, { read, frame });
  }
  if (read.kind === "message" && read.state === "begun") {
    state.onMessageBegun?.(read.uuid);
  }
  if (isTurnTold) {
    observers.onTurn?.(isLedgerOpen(state.running));
  }
}

export type { DecodedChildLine, OutputObservers };
export { readChildLine };
