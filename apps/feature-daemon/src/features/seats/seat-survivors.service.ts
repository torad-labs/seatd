import type { ScopeName } from "#kernel/scope-name.ts";
import type { CapacityCount } from "./seat-capacity.policy.ts";
import { occupiesCapacity } from "./seat-capacity.policy.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import type { SurvivorScan } from "./seat-scopes.port.ts";
import { scopeOf } from "./seat-state-view.policy.ts";

function reclaimClearedStuckScopes(core: SeatCore, liveScopes: readonly ScopeName[]): void {
  const active = new Set<ScopeName>(liveScopes);
  for (const record of [...core.deps.registry.live()]) {
    if (record.state.kind === "stuck" && !active.has(record.state.scope)) {
      const runtime = core.runtimes.get(record.seat);
      if (runtime !== undefined) {
        dispatch({ core, seat: record.seat, runtime }, { kind: "scopeStopped", outcome: "gone" });
      }
    }
  }
}

/**
 * The scopes this daemon's seats run in. A seat admitted to register a running process again (32-pipe-seats.md
 * section 4) owns the scope that process runs in from its admission, before its state names it: when every Desktop
 * session's launcher registers again at once after a restart, the ones admitted first would otherwise hold a slot and
 * still be counted among the survivors, and fill the fleet twice over.
 */
function ownScopes(core: SeatCore): ReadonlySet<ScopeName> {
  const owned = new Set<ScopeName>();
  for (const record of core.deps.registry.live()) {
    const scope = scopeOf(record.state) ?? core.runtimes.get(record.seat)?.external?.scope?.scope;
    if (scope !== undefined) {
      owned.add(scope);
    }
  }
  return owned;
}

/** A failed scan keeps the last known survivors, but marks them unknown. */
function applySurvivorScan(core: SeatCore, scan: SurvivorScan): void {
  if (scan.kind === "known") {
    reclaimClearedStuckScopes(core, scan.scopes);
    core.survivors = scan.scopes;
    core.isSurvivorSetKnown = true;
    return;
  }
  core.isSurvivorSetKnown = false;
}

/**
 * The slots taken now. A launch that adopts a surviving scope, as a pipe seat's caller registering its process again
 * after a restart does, takes the slot that scope already holds, so that scope is not counted against it.
 */
export function capacityCount(
  core: SeatCore,
  options: { readonly adoptedScope?: ScopeName | undefined } = {},
): CapacityCount {
  const owned = ownScopes(core);
  return {
    occupied: core.deps.registry
      .live()
      .map((record) => record.state)
      .filter(occupiesCapacity),
    survivors: core.survivors.filter((scope) => !owned.has(scope) && scope !== options.adoptedScope),
    maxSeats: core.deps.limits.maxSeats,
    isSurvivorSetKnown: core.isSurvivorSetKnown,
  };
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
