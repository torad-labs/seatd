import type { SeatName } from "#kernel/seat-name.ts";
import type { RunningSession, RunningSessionPort } from "./running-session.port.ts";

export interface RunningSessionMemory extends RunningSessionPort {
  /** The session the seat's harness has on disk from now on, and its process; undefined when none can be told. */
  set(seat: SeatName, session: RunningSession | undefined): void;
}

/** The sessions live seats run, as the transcript files would show them, held in memory. */
export function createRunningSessionMemory(): RunningSessionMemory {
  const sessions = new Map<SeatName, RunningSession>();
  return {
    sessionOf: (seat: SeatName): RunningSession | undefined => sessions.get(seat),
    set: (seat: SeatName, session: RunningSession | undefined): void => {
      if (session === undefined) {
        sessions.delete(seat);
        return;
      }
      sessions.set(seat, session);
    },
  };
}
