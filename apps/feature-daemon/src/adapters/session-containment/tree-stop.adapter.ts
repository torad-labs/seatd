import type { PidIdentity, TreeStop } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome, SparedProcesses } from "#features/seats/seat-scopes.port.ts";
import { createFrozenHold } from "./frozen-hold.ts";
import { type StopDeps, stopTree } from "./scope-stop.ts";

/*
 * TreeStop over ProcessFacts and signals: the stop session containment ends a scope by (scope-stop.ts), of one
 * process's tree. Both containments' seats need it, since a program can leave a systemd scope for another one, which
 * is never stopped for it: other processes may run there.
 */

function createTreeStop(deps: Omit<StopDeps, "hold">): TreeStop {
  const hold = createFrozenHold(deps);
  return {
    stopTree: (root: PidIdentity, spared: SparedProcesses): Promise<ScopeStopOutcome> =>
      stopTree({ ...deps, hold, ownProcesses: () => [...deps.ownProcesses(), ...spared()] }, root),
  };
}

export { createTreeStop };
