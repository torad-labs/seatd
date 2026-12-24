import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidIdentity, TreeStop } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome, SparedProcesses } from "#features/seats/seat-scopes.port.ts";
import { createFrozenHold } from "./frozen-hold.ts";
import { type StopDeps, stopTree } from "./scope-stop.ts";

/*
 * TreeStop over ProcessFacts and signals: the stop session containment ends a scope by (scope-stop.ts), of one
 * process's tree. Both containments' seats need it, since a program can leave a systemd scope for another one, which
 * is never stopped for it: other processes may run there.
 */

/** The signals of one stop, which goes on past each process it may not signal, logged once however many it is sent. */
function pidsPastRefusals({ pids, logger }: Pick<StopDeps, "pids" | "logger">): StopDeps["pids"] {
  const refused = new Set<number>();
  return {
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> =>
      pids.signal(target, signal).catch((refusal: unknown) => {
        if (!refused.has(target.pid)) {
          refused.add(target.pid);
          logger.warn("a stop could not signal a process", { pid: target.pid, error: String(refusal) });
        }
      }),
  };
}

/**
 * The stop of a process and what is below it. A process the system will not let this user signal, as the command `sudo`
 * runs, is left, and the stop answers `failed` if it goes on running, with everything else ended.
 */
function createTreeStop(deps: Omit<StopDeps, "hold">): TreeStop {
  const hold = createFrozenHold(deps);
  return {
    stopTree: (root: PidIdentity, spared: SparedProcesses): Promise<ScopeStopOutcome> =>
      stopTree(
        {
          ...deps,
          pids: pidsPastRefusals(deps),
          hold,
          ownProcesses: () => [...deps.ownProcesses(), ...spared()],
        },
        root,
      ),
  };
}

export { createTreeStop };
