import type { SeatSignal } from "./seat.types.ts";
import type { PidControl, PidIdentity } from "./seat-pipe.port.ts";

/** The host's processes in memory, by pid, each with the start the host gave it. */
export interface PidControlMemory extends PidControl {
  /** A process starts with the pid, after any other that had it. */
  run(pid: number): void;
  /** The process with the pid ends. */
  end(pid: number): void;
  /** Every signal a process was sent, in order. */
  readonly signals: readonly { readonly pid: number; readonly signal: SeatSignal }[];
}

/** A process table where each process a pid is given starts later than the one before it. */
export function createPidControlMemory(): PidControlMemory {
  const starts = new Map<number, string>();
  const signals: { pid: number; signal: SeatSignal }[] = [];
  let started = 0;
  return {
    signals,
    run: (pid: number): void => {
      started += 1;
      starts.set(pid, String(started));
    },
    end: (pid: number): void => {
      starts.delete(pid);
    },
    startOf: (pid: number): Promise<string | undefined> => Promise.resolve(starts.get(pid)),
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      if (starts.get(target.pid) === target.start) {
        signals.push({ pid: target.pid, signal });
      }
      return Promise.resolve();
    },
  };
}
