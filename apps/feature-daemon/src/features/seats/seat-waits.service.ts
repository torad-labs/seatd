import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { seatKeyOf } from "./seat-names.service.ts";
import { awaitSpawns } from "./seat-spawn.service.ts";

/** What a caller waits on before it stops a seat, or starts one under a name that was in use. */
interface SeatWaits {
  /**
   * Resolves once every spawn of this seat that was in flight when it was asked has answered, and
   * says whether there was one. A spawn is in flight from its call to its answer. While it waits on
   * its containment before admission the seat has no record, so a kill alone finds nothing to stop and the
   * seat comes up after it. The wait lasts as long as those spawns do, which their own bounds limit
   * (the survivor scan's timeout), and a spawn asked for later is not waited on.
   */
  awaitSpawns(seat: SeatName): Promise<boolean>;
  /**
   * Waits while a seat of this name that was stopped, or whose program ended, is still ending, and says whether it
   * ended in time, so a spawn asked for right after a stop takes its place. Undefined when none is ending: the spawn
   * then starts at once, so a stop asked for behind it finds it in flight. A seat that runs is not waited for: its
   * name is taken.
   */
  untilStopped(seat: SeatName): Promise<boolean> | undefined;
}

/**
 * How long a respawn or a spawn waits for the seat it follows to settle: a scoped seat's stop may be retried 5 times
 * 2 s apart by default (`SeatLimits.scopeStops`), and this leaves twice that.
 */
const END_DEADLINE_MS = 20_000;

function hasEnded(core: SeatCore, seat: SeatName): boolean {
  const kind = core.deps.registry.get(seat)?.state.kind;
  return kind === undefined || kind === "settled";
}

/** Resolves true once the seat is gone or settled, false when the deadline passes first (a stuck scope). */
function waitUntilEnded(core: SeatCore, seat: SeatName): Promise<boolean> {
  if (hasEnded(core, seat)) {
    return Promise.resolve(true);
  }
  const { clock } = core.deps;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const finish = (isEnded: boolean): void => {
    core.settleWaiters.delete(check);
    clock.clearTimer(timer);
    resolve(isEnded);
  };
  const check = (): void => {
    if (hasEnded(core, seat)) {
      finish(true);
    }
  };
  const timer = clock.setTimer(END_DEADLINE_MS, (): void => finish(false));
  core.settleWaiters.add(check);
  return promise;
}

function untilStopped(core: SeatCore, name: SeatName): Promise<boolean> | undefined {
  const seat = seatKeyOf(core, name);
  const kind = core.deps.registry.get(seat)?.state.kind;
  if (kind === "killing" || kind === "exitedAwaitingScope") {
    return waitUntilEnded(core, seat);
  }
  return undefined;
}

function seatWaits(core: SeatCore): SeatWaits {
  return {
    awaitSpawns: (seat: SeatName): Promise<boolean> => awaitSpawns(core, seat),
    untilStopped: (seat: SeatName): Promise<boolean> | undefined => untilStopped(core, seat),
  };
}

export type { SeatWaits };
export { seatWaits, waitUntilEnded };
