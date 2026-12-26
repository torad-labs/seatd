import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { type EndWaitOptions, isEnding, untilEnded } from "./seat-end-wait.service.ts";
import { awaitSpawns, stopLaunches, trackLaunch } from "./seat-launches.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

/** What a caller waits on before it stops a seat, or starts one under a name that was in use. */
interface SeatWaits {
  /**
   * Resolves once every spawn of this seat that was in flight when it was asked has answered, and
   * says whether there was one. A spawn is in flight from its call to its answer. While it waits on
   * its containment before admission the seat has no record, so a kill alone finds nothing to stop and the
   * seat comes up after it. The wait lasts as long as those spawns do, and a spawn asked for later is not waited on.
   */
  awaitSpawns(seat: SeatName): Promise<boolean>;
  /**
   * Ends every launch that waits for the seat's current generation to end, or for the host to count the seats of an
   * earlier daemon, each answered that the seat was stopped. A
   * stop asks this before it waits on the spawns in flight; a kill without a label ends them itself.
   */
  stopLaunches(seat: SeatName): void;
  /** Whether the seat was stopped or its program ended, and it has not settled yet. */
  isEnding(seat: SeatName): boolean;
  /**
   * Waits while a seat of this name is ending, for a launch that has to read or plan something once it has. In flight as
   * a spawn is, so a stop ends it. Ok at once when no seat is ending, one that runs included.
   */
  untilEnded(
    seat: SeatName,
    options?: Pick<EndWaitOptions, "connectionLost" | "deadline">,
  ): Promise<Result<void, SpawnFailure>>;
}

function seatWaits(core: SeatCore): SeatWaits {
  return {
    awaitSpawns: (seat: SeatName): Promise<boolean> => awaitSpawns(core, seat),
    stopLaunches: (seat: SeatName): void => stopLaunches(core, seat),
    isEnding: (seat: SeatName): boolean => isEnding(core, seat, true),
    untilEnded: (
      seat: SeatName,
      options?: Pick<EndWaitOptions, "connectionLost" | "deadline">,
    ): Promise<Result<void, SpawnFailure>> =>
      trackLaunch(core, {
        seat,
        launch: (stopped: AbortSignal) =>
          untilEnded(core, seat, { ...options, stopped, isStuckAwaited: true }),
      }),
  };
}

export type { SeatWaits };
export { seatWaits };
