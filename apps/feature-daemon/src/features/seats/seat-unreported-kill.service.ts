import { HOLDER_ENDED_CAUSE, type SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import { isLeaderLifeEnded } from "./seat-leader-life.service.ts";

/*
 * A killed seat whose process's exit is not reported: its terminal holder stopped answering, or is connected and says
 * nothing. It is ended without that report only on proof that this very process is dead: the leader's recorded life has
 * ended. Where the leader is placed proves nothing of that: a launcher the holder's end reparented reads outside its
 * scope while it still runs, and may enter it after.
 */

/**
 * How long a killed process's exit is waited for from a holder that is still connected, before the process's own life
 * decides. A holder that answers reports an exit within milliseconds, or its 250 ms grace for output still draining.
 */
const EXIT_REPORT_WAIT_MS = 2000;

/**
 * Whether the seat is still being killed, its stop answered, and its leader's recorded life ended: no unit is left, and
 * no leader to make one. A seat not being killed, one whose stop has not answered, and a leader not proven dead are each
 * left to the exit.
 */
function isKillProven(generation: SeatGeneration): boolean {
  const state = generation.core.deps.registry.get(generation.seat)?.state;
  return (
    isCurrent(generation) &&
    state?.kind === "killing" &&
    state.isScopeStopConfirmed &&
    isLeaderLifeEnded(generation, state.pid)
  );
}

/**
 * Ends a killed seat proven dead once its exit can no longer be reported as it happens: it ended because its holder did,
 * and nobody saw how. A process whose exit is reported is left to the exit.
 */
function endUnreportedKill(generation: SeatGeneration, onEvent: (event: SeatLifecycleEvent) => void): void {
  if (generation.runtime.process?.isReportable?.() === false && isKillProven(generation)) {
    onEvent({ kind: "leaderVanished", cause: HOLDER_ENDED_CAUSE, isLifeEnded: true });
  }
}

/**
 * Settles a killed seat whose stop has just answered: at once where its exit can no longer be reported, or else, where
 * its holder has not reported it within `EXIT_REPORT_WAIT_MS`, on the same proof. Without that proof by then the stop has
 * failed whatever it answered, so it is tried again and the seat is stuck once every try is spent. The seat's end clears
 * the timer. A process no holder reports, as a pipe seat's, has none: its own exit is watched for.
 */
function settleAnsweredKill(generation: SeatGeneration, onEvent: (event: SeatLifecycleEvent) => void): void {
  endUnreportedKill(generation, onEvent);
  const { core, seat, runtime } = generation;
  const state = core.deps.registry.get(seat)?.state;
  if (!isCurrent(generation) || state?.kind !== "killing" || !state.isScopeStopConfirmed) {
    return;
  }
  if (runtime.process?.isReportable === undefined) {
    return;
  }
  runtime.stopTimer = core.deps.clock.setTimer(EXIT_REPORT_WAIT_MS, () => {
    runtime.stopTimer = undefined;
    if (isKillProven(generation)) {
      onEvent({ kind: "leaderVanished", isLifeEnded: true });
    } else {
      onEvent({
        kind: "scopeStopFailed",
        reason: "the leader's end was not reported in time and is not proven",
      });
    }
  });
}

export { EXIT_REPORT_WAIT_MS, endUnreportedKill, settleAnsweredKill };
