import { HOLDER_ENDED_CAUSE, type SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import { isLeaderLifeEnded } from "./seat-leader-life.service.ts";

/*
 * A killed seat whose terminal holder stopped answering, so its process's exit cannot be reported as it happens. It is
 * ended without that report only on proof that this very process is dead: the leader's recorded life has ended. Where
 * the leader is placed proves nothing of that: a launcher the holder's end reparented reads outside its scope while it
 * still runs, and may enter it after.
 */

/**
 * Ends a killed seat whose stop has answered, once its exit can no longer be reported as it happens and its leader's
 * recorded life has ended: it ended because its holder did, and nobody saw how. Its stop answered, so no unit is left,
 * and with the life ended no leader is left to make one. A seat not being killed, one whose stop has not answered, a
 * process whose exit is reported, and a leader not proven dead are each left to the exit.
 */
function endUnreportedKill(generation: SeatGeneration, onEvent: (event: SeatLifecycleEvent) => void): void {
  const state = generation.core.deps.registry.get(generation.seat)?.state;
  if (!isCurrent(generation) || state?.kind !== "killing" || !state.isScopeStopConfirmed) {
    return;
  }
  if (generation.runtime.process?.isReportable?.() !== false) {
    return;
  }
  if (isLeaderLifeEnded(generation, state.pid)) {
    onEvent({ kind: "leaderVanished", cause: HOLDER_ENDED_CAUSE, isLifeEnded: true });
  }
}

export { endUnreportedKill };
