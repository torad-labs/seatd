import type { ScopeName } from "#kernel/scope-name.ts";
import { releaseCapacityWaiters } from "./seat-capacity.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { leaderLeftBy } from "./seat-leader-stop.service.ts";
import type { SurvivorScan } from "./seat-scopes.port.ts";

/**
 * Frees each stuck seat whose scope the scan no longer lists. That says what a stop finding no unit says, and no more of
 * the seat's leader, which may run on in another scope.
 */
function reclaimClearedStuckScopes(core: SeatCore, liveScopes: readonly ScopeName[]): void {
  const active = new Set<ScopeName>(liveScopes);
  for (const { seat, state } of [...core.deps.registry.live()]) {
    const runtime = core.runtimes.get(seat);
    if (
      state.kind === "stuck" &&
      state.scope !== undefined &&
      !active.has(state.scope) &&
      runtime !== undefined
    ) {
      const generation = { core, seat, runtime };
      if (leaderLeftBy(generation, { scope: state.scope, outcome: "gone" }) === undefined) {
        dispatch(generation, { kind: "scopeStopped", outcome: "gone" });
      }
    }
  }
}

/**
 * A failed scan keeps the last known survivors, but marks them unknown. An answered one may free slots, by a survivor
 * that ended or by a set that was unknown becoming known, so the callers waiting for one are told.
 */
function applySurvivorScan(core: SeatCore, scan: SurvivorScan): void {
  if (scan.kind === "known") {
    reclaimClearedStuckScopes(core, scan.scopes);
    core.survivors = scan.scopes;
    core.isSurvivorSetKnown = true;
    releaseCapacityWaiters(core);
    return;
  }
  core.isSurvivorSetKnown = false;
}

/** Starts a survivor scan, or joins the one in flight. Never rejects: a scan that throws is unknown. */
export function scanSurvivors(core: SeatCore): Promise<void> {
  core.survivorScan ??= core.deps.scopes
    .listSurvivors(core.deps.limits.survivorScanTimeoutMs)
    .then(
      (scan) => {
        applySurvivorScan(core, scan);
      },
      (scanError: unknown) => {
        core.isSurvivorSetKnown = false;
        core.deps.logger.error("survivor scan threw; the survivors are unknown", {
          scanError: String(scanError),
        });
      },
    )
    .finally(() => {
      core.survivorScan = undefined;
    });
  return core.survivorScan;
}
