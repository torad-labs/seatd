import type { SeatSignal } from "./seat.types.ts";
import type { PidControl, PidIdentity, PidOnly, PidPresence } from "./seat-pipe.port.ts";

/** The host's processes in memory, by pid, each with the start the host gave it. */
export interface PidControlMemory extends PidControl {
  /** A process starts with the pid, after any other that had it. */
  run(pid: number): void;
  /** The process with the pid ends. */
  end(pid: number): void;
  /** The host stops answering for the pid: whether a process has it, and which, cannot be read. */
  obscure(pid: number): void;
  /** Every signal a process was sent, in order. */
  readonly signals: readonly { readonly pid: number; readonly signal: SeatSignal }[];
}

/** A process table where each process a pid is given starts later than the one before it. */
export function createPidControlMemory(): PidControlMemory {
  const starts = new Map<number, string>();
  const signals: { pid: number; signal: SeatSignal }[] = [];
  const obscured = new Set<number>();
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
    obscure: (pid: number): void => {
      obscured.add(pid);
    },
    startOf: (pid: number): Promise<string | undefined> => {
      if (obscured.has(pid)) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(starts.get(pid));
    },
    presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> => {
      const start = starts.get(target.pid);
      if (obscured.has(target.pid) || (start !== undefined && target.start === undefined)) {
        return Promise.resolve("unknown");
      }
      if (start === undefined || start !== target.start) {
        return Promise.resolve("gone");
      }
      return Promise.resolve("alive");
    },
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      if (!obscured.has(target.pid) && starts.get(target.pid) === target.start) {
        signals.push({ pid: target.pid, signal });
      }
      return Promise.resolve();
    },
  };
}
