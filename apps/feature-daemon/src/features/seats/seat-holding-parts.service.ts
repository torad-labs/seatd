import { type AdoptedSeat, takeOverSeats } from "./seat-adoption.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { drainSeats, killAllSeats, stampLiveSeats } from "./seat-drain.service.ts";
import { type HolderReturnListener, listenToHolding, stopHeldSeats } from "./seat-handover.service.ts";
import { flushRefusalLog } from "./seat-refusal-log.service.ts";

/** How the seats drain at the daemon's stop: the deadline, and whether a terminal holder stops with the daemon. */
interface SeatDrainOptions {
  readonly deadlineMs: number;
  /**
   * The holder stops with the daemon, at the user manager's stop, so its seats end rather than go on.
   * Absent, false: a stop of the daemon's own hands them on.
   */
  readonly shouldEndSeats?: boolean;
}

/** The parts of the service that differ when the seats' terminals live in the terminal holder. */
interface HoldingParts {
  takeOver(): Promise<readonly AdoptedSeat[]>;
  drain(options: SeatDrainOptions): Promise<{ readonly unsettled: number }>;
  stampLiveSeats(reason: "faultTruncated"): void;
  killAllSeats(): void;
  onHolderReturned(listener: HolderReturnListener): void;
}

/** A drain that, whichever way it ends, tells the refusals the log still holds back. */
async function drainTelling(
  core: SeatCore,
  drain: () => Promise<{ readonly unsettled: number }>,
): Promise<{ readonly unsettled: number }> {
  try {
    return await drain();
  } finally {
    flushRefusalLog(core);
  }
}

function inProcessParts(core: SeatCore): HoldingParts {
  return {
    takeOver: () => takeOverSeats(core),
    drain: (options: SeatDrainOptions) => drainTelling(core, () => drainSeats(core, options)),
    stampLiveSeats: (reason: "faultTruncated"): void => {
      stampLiveSeats(core, reason);
    },
    killAllSeats: (): void => {
      killAllSeats(core);
    },
    // With the seats in this process no holder stops them, so no listener is ever called.
    onHolderReturned: (): void => undefined,
  };
}

function holdingParts(core: SeatCore): HoldingParts {
  const { holding, logger } = core.deps;
  if (holding === undefined) {
    return inProcessParts(core);
  }
  const listening = listenToHolding(core, holding);
  return {
    takeOver: async (): Promise<readonly AdoptedSeat[]> => {
      const adopted = await takeOverSeats(core);
      listening.startCheckpoints();
      return adopted;
    },
    drain: (options: SeatDrainOptions) => drainTelling(core, () => stopHeldSeats(core, holding, options)),
    stampLiveSeats: (): void => {
      core.isDraining = true;
      core.isHandingOver = true;
      logger.warn("the daemon is crashing; its seats run on in the terminal holder for the next one");
    },
    killAllSeats: (): void => holding.detach(),
    onHolderReturned: (listener: HolderReturnListener): void => listening.onHolderReturned(listener),
  };
}

export type { SeatDrainOptions };
export { holdingParts };
