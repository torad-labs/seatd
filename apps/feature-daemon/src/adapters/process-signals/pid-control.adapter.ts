import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import { type ProcessStart, parseProcessStart, wallClockMsOf } from "@seatd/host/process-start";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity, PidOnly, PidPresence } from "#features/seats/seat-pipe.port.ts";

/** What a pipe seat's process is asked of the host through. */
interface PidControlDeps {
  readonly signals: ProcessSignals;
  /** How the host writes a start on the wall clock. */
  readonly facts: Pick<ProcessFacts, "startAs">;
}

/** The start of the life `pid` names now, when that is a life this user may signal. */
function startOf(signals: ProcessSignals, pid: number): ProcessStart | undefined {
  const life = signals.lifeOf(pid);
  if (life.kind !== "known") {
    return undefined;
  }
  return life.value.start;
}

/** When the life `pid` names now started on the wall clock, by the second the host dates it to. */
function startedAtMs(deps: PidControlDeps, pid: number): number | undefined {
  const start = startOf(deps.signals, pid);
  if (start === undefined) {
    return undefined;
  }
  return wallClockMsOf(deps.facts.startAs(start, "utc-ctime-seconds"));
}

/** Whether that life is still there; a start that is not one the host gives names no life it can answer for. */
function presenceOf(signals: ProcessSignals, target: PidIdentity | PidOnly): PidPresence {
  if (target.start === undefined) {
    return signals.presenceOf({ pid: target.pid });
  }
  const start = parseProcessStart(target.start);
  if (start === undefined) {
    return "unknown";
  }
  return signals.presenceOf({ pid: target.pid, start });
}

/** Signals that very life of the pid. A life gone, or one the host will not answer for, is sent nothing. */
function signalLife(signals: ProcessSignals, target: PidIdentity, signal: SeatSignal): Promise<void> {
  const start = parseProcessStart(target.start);
  if (start === undefined) {
    return Promise.resolve();
  }
  const delivery = signals.signal({ pid: target.pid, start }, signal);
  if (delivery === "refused") {
    return Promise.reject(new Error(`the system refused ${signal} to pid ${target.pid}`));
  }
  return Promise.resolve();
}

/**
 * Signals and liveness for a pipe seat's process by its pid, over the host's process signals (32-pipe-seats.md). No
 * terminal holds such a process, so its pid is the daemon's only handle on it, bound to its start: a pid the host
 * gave another process once the seat's ended is never signalled. A pid that is gone is not an error: the seat's
 * exit reaches it another way.
 */
export function createPidControl(deps: PidControlDeps): PidControl {
  return {
    startOf: (pid: number): Promise<string | undefined> => Promise.resolve(startOf(deps.signals, pid)),
    startedAtMs: (pid: number): Promise<number | undefined> => Promise.resolve(startedAtMs(deps, pid)),
    presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> =>
      Promise.resolve(presenceOf(deps.signals, target)),
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> =>
      signalLife(deps.signals, target, signal),
  };
}
