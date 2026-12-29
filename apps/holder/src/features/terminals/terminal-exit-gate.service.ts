import type { Clock, TimerId } from "@seatd/host/clock.port";
import type { TerminalExit } from "./terminal.types.ts";

/*
 * When one terminal's exit is reported (doc 20 section 2): once its process has ended and its pseudo-terminal has
 * given its last output, so a chunk the process wrote just before it ended always comes before its exit. A
 * descendant that keeps the terminal open past the process holds the exit back no longer than the grace below.
 */

/** How long after its process ends a terminal's exit waits for the pseudo-terminal's end before it is reported. */
const EXIT_GRACE_MS = 250;

interface GateState {
  readonly clock: Clock;
  report(exit: TerminalExit): void;
  processExit: TerminalExit | undefined;
  reportedExit: TerminalExit | undefined;
  isOutputDone: boolean;
  isCancelled: boolean;
  graceTimer: TimerId | undefined;
}

function _stopGrace(state: GateState): void {
  if (state.graceTimer !== undefined) {
    state.clock.clearTimer(state.graceTimer);
    state.graceTimer = undefined;
  }
}

function _report(state: GateState): void {
  const exit = state.processExit;
  if (exit === undefined || state.reportedExit !== undefined || state.isCancelled) {
    return;
  }
  _stopGrace(state);
  state.reportedExit = exit;
  state.report(exit);
}

/** One terminal's exit, held back until its last output. */
export interface ExitGate {
  processEnded(exit: TerminalExit): void;
  /** The pseudo-terminal gave its last output, or was closed and gives no more. */
  outputDone(): void;
  /** The exit is never reported. */
  cancel(): void;
  /** How the process ended, once it has. */
  processExit(): TerminalExit | undefined;
  /** The exit, once it was reported. */
  reportedExit(): TerminalExit | undefined;
}

export interface ExitGateOptions {
  readonly clock: Clock;
  report(exit: TerminalExit): void;
}

export function createExitGate(options: ExitGateOptions): ExitGate {
  const state: GateState = {
    clock: options.clock,
    report: options.report,
    processExit: undefined,
    reportedExit: undefined,
    isOutputDone: false,
    isCancelled: false,
    graceTimer: undefined,
  };
  return {
    processEnded: (exit: TerminalExit): void => {
      if (state.processExit !== undefined) {
        return;
      }
      state.processExit = exit;
      if (state.isOutputDone) {
        _report(state);
      } else if (!state.isCancelled) {
        state.graceTimer = state.clock.setTimer(EXIT_GRACE_MS, (): void => _report(state));
      }
    },
    outputDone: (): void => {
      state.isOutputDone = true;
      _report(state);
    },
    cancel: (): void => {
      state.isCancelled = true;
      _stopGrace(state);
    },
    processExit: (): TerminalExit | undefined => state.processExit,
    reportedExit: (): TerminalExit | undefined => state.reportedExit,
  };
}
