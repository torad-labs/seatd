import type { Clock } from "#kernel/clock.port.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusActivityObservation } from "./status.types.ts";
import type { StatusActivityPort } from "./status-activity.port.ts";

/*
 * What each seat is doing, kept in memory and read by the clock: a seat at its prompt or one running, and a seat whose
 * files take a while to read, whose every read ends only once the clock has moved on by that long. A read reports the
 * seat as it was when the read began.
 */

/** A seat's activity as a test sets it: at its prompt, running and using CPU, or with processes nothing can observe. */
type SeatDoing = "idle" | "working" | "unobserved";

function observationOf(doing: SeatDoing, at: number): StatusActivityObservation {
  if (doing === "unobserved") {
    return {
      observedAt: at,
      openedAt: undefined,
      lastOutputAt: undefined,
      frame: undefined,
      patterns: undefined,
      processes: undefined,
    };
  }
  const isWorking = doing === "working";
  let cpuDeltaTicks = 0;
  let terminalInputCount = 1;
  if (isWorking) {
    cpuDeltaTicks = 1;
    terminalInputCount = 0;
  }
  return {
    observedAt: at,
    openedAt: undefined,
    lastOutputAt: undefined,
    frame: undefined,
    patterns: undefined,
    processes: {
      sampledAt: at,
      coverage: "scope",
      processCount: 1,
      cpuDeltaTicks,
      hasRunnable: isWorking,
      hasIoWait: false,
      hasUnresolvedWaits: false,
      terminalInputCount,
      isComplete: true,
      uncertainties: [],
    },
  };
}

export interface StatusActivityMemory extends StatusActivityPort {
  set(seat: SeatName, doing: SeatDoing): void;
  /** What the seat's transcript says of its model's output from now on; undefined: nothing. */
  setModel(seat: SeatName, model: TranscriptModelOutput | undefined): void;
  /** Each read of the seat from now on ends `ms` later by the clock. */
  readsTake(seat: SeatName, ms: number): void;
}

export function createStatusActivityMemory(clock: Clock): StatusActivityMemory {
  const doings = new Map<SeatName, SeatDoing>();
  const readTimes = new Map<SeatName, number>();
  const models = new Map<SeatName, TranscriptModelOutput>();
  return {
    read: (seat: SeatName): Promise<StatusActivityObservation> => {
      const observation = {
        ...observationOf(doings.get(seat) ?? "idle", clock.now()),
        model: models.get(seat),
      };
      const ms = readTimes.get(seat) ?? 0;
      if (ms <= 0) {
        return Promise.resolve(observation);
      }
      return new Promise((resolve) => {
        clock.setTimer(ms, () => resolve(observation));
      });
    },
    set: (seat: SeatName, doing: SeatDoing): void => {
      doings.set(seat, doing);
    },
    setModel: (seat: SeatName, model: TranscriptModelOutput | undefined): void => {
      if (model === undefined) {
        models.delete(seat);
        return;
      }
      models.set(seat, model);
    },
    readsTake: (seat: SeatName, ms: number): void => {
      readTimes.set(seat, ms);
    },
  };
}
