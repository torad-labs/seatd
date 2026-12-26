import type { ScopeName } from "#kernel/scope-name.ts";
import { settledWithin } from "#kernel/settled-within.ts";
import { releaseCapacityWaiters } from "./seat-capacity.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { leaderLeftBy } from "./seat-leader-stop.service.ts";
import type { SurvivorScan } from "./seat-scopes.port.ts";

/**
 * When a scan that never ends is killed. systemctl asks the user manager once for each scope and gives up on any one
 * answer itself, so a slow scan ends on its own and this is only for a systemctl that hangs. A scan killed early would
 * leave the next one to start from nothing, and on a slow host none would ever answer.
 */
const HUNG_SCAN_MS = 600_000;

/** The scopes of the seats that are stuck now. */
function stuckScopes(core: SeatCore): ReadonlySet<ScopeName> {
  return new Set(
    core.deps.registry.live().flatMap(({ state }) => {
      if (state.kind === "stuck" && state.scope !== undefined) {
        return [state.scope];
      }
      return [];
    }),
  );
}

/**
 * Frees each stuck seat whose scope the scan no longer lists. That says what a stop finding no unit says, and no more of
 * the seat's leader, which may run on in another scope. Only a seat that was stuck as the scan began, `asked`: a slow
 * scan may have looked before a later one's scope was made, and its silence says nothing of that scope.
 */
function reclaimClearedStuckScopes(
  core: SeatCore,
  liveScopes: readonly ScopeName[],
  { asked }: { readonly asked: ReadonlySet<ScopeName> },
): void {
  const active = new Set<ScopeName>(liveScopes);
  for (const { seat, state } of [...core.deps.registry.live()]) {
    const runtime = core.runtimes.get(seat);
    if (
      state.kind === "stuck" &&
      state.scope !== undefined &&
      asked.has(state.scope) &&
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
function applySurvivorScan(
  core: SeatCore,
  scan: SurvivorScan,
  { asked }: { readonly asked: ReadonlySet<ScopeName> },
): void {
  if (scan.kind === "known") {
    reclaimClearedStuckScopes(core, scan.scopes, { asked });
    core.survivors = scan.scopes;
    core.isSurvivorSetKnown = true;
    releaseCapacityWaiters(core);
    return;
  }
  core.isSurvivorSetKnown = false;
  core.survivorScanImpossible = scan.impossible;
}

/** Starts a survivor scan, or joins the one in flight. Never rejects: a scan that throws is unknown. */
function scanInFlight(core: SeatCore): Promise<void> {
  if (core.survivorScan !== undefined) {
    return core.survivorScan;
  }
  const asked = stuckScopes(core);
  core.survivorScan = core.deps.scopes
    .listSurvivors(HUNG_SCAN_MS)
    .then(
      (scan) => {
        applySurvivorScan(core, scan, { asked });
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

/**
 * Waits for a survivor scan, the one in flight if there is one, `survivorScanTimeoutMs` at most. A scan that takes
 * longer goes on, and whoever asks next joins it. Until it answers, what the last one said stands: the survivors it
 * listed, or, when none has answered, a set that is unknown, which a spawn goes on waiting for (`untilJudgeable`).
 */
export async function scanSurvivors(core: SeatCore): Promise<void> {
  const { clock, limits, logger } = core.deps;
  const waitedMs = limits.survivorScanTimeoutMs;
  if (!(await settledWithin(scanInFlight(core), { clock, ms: waitedMs }))) {
    logger.warn("the survivor scan has not answered yet; it goes on, and the next to ask joins it", {
      waitedMs,
    });
  }
}
