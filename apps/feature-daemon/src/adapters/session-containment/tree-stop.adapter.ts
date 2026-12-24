import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidIdentity, TreeStop } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import { createFrozenHold } from "./frozen-hold.ts";
import { type StopDeps, stopTree } from "./scope-stop.ts";

/*
 * TreeStop over ProcessFacts and signals: the stop session containment ends a scope by (scope-stop.ts), of one
 * process's tree. Both containments' seats need it, since a program can leave a systemd scope for another one, which
 * is never stopped for it: other processes may run there.
 */

/**
 * The stop of a process and what it started. A process the system will not let this user signal, as one under sudo, is
 * logged and left, and the stop then answers `failed`, with everything else ended.
 */
function createTreeStop(deps: Omit<StopDeps, "hold">): TreeStop {
  const { logger } = deps;
  const pids = {
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> =>
      deps.pids.signal(target, signal).catch((refusal: unknown) => {
        logger.warn("a stop could not signal a process", { pid: target.pid, error: String(refusal) });
      }),
  };
  const hold = createFrozenHold({ pids, logger });
  return {
    stopTree: (root: PidIdentity): Promise<ScopeStopOutcome> => stopTree({ ...deps, pids, hold }, root),
  };
}

export { createTreeStop };
