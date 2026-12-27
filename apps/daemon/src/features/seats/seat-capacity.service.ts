import type { ScopeName } from "#kernel/scope-name.ts";
import { type CapacityCount, isCapacityOpen, occupiesCapacity } from "./seat-capacity.policy.ts";
import type { CapacityReading } from "./seat-capacity-wait.types.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { scopeOf } from "./seat-state-view.policy.ts";

/**
 * The scopes this daemon's seats run in. A seat admitted to register a running process again (docs/architecture.md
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

/** Answers every held caller that a spawn would be admitted, with the count that says so. */
function answerAll(core: SeatCore, count: CapacityCount): void {
  const released = [...core.capacityWaiters];
  const reading = readingOf(count, released.length - 1);
  for (const waiter of released) {
    waiter.answer({ kind: "available", reading, hasWaited: true });
  }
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
    scanImpossible: core.survivorScanImpossible,
  };
}

/** The count as a waiter is told it, beside how many other callers were waiting as it was answered. */
export function readingOf(count: CapacityCount, waiters: number): CapacityReading {
  return {
    occupied: count.occupied.length,
    survivors: count.survivors.length,
    maxSeats: count.maxSeats,
    isSurvivorSetKnown: count.isSurvivorSetKnown !== false,
    waiters,
  };
}

/**
 * Whether a spawn asked now would pass admission's capacity gate: the admission test itself, on a daemon still taking
 * spawns. A draining or quiesced daemon refuses every spawn, so no slot it frees is one a waiter could take.
 */
export function isAdmissibleNow(core: SeatCore, count: CapacityCount): boolean {
  return !(core.isDraining || core.quiesced.signal.aborted) && isCapacityOpen(count);
}

/**
 * Answers every held caller once the admission test passes, as a survivor scan that answered calls it. A hint, not a
 * reservation: one opening answers them all, and the next spawn decides.
 */
export function releaseCapacityWaiters(core: SeatCore): void {
  if (core.capacityWaiters.size === 0) {
    return;
  }
  const count = capacityCount(core);
  if (isAdmissibleNow(core, count)) {
    answerAll(core, count);
  }
}

/**
 * After a change that can free a slot (a seat settled or removed, a stuck scope proven empty): answers every held
 * caller once the admission test passes. While survivors, a stuck seat or an unknown survivor set hold it shut, a
 * spawn refused now would ask the host first, and so the held callers do, since the last scan may count a scope that
 * just ended, or may not have answered at all.
 */
export function releaseAfterChange(core: SeatCore): void {
  const [first] = core.capacityWaiters;
  if (first === undefined) {
    return;
  }
  const count = capacityCount(core);
  if (isAdmissibleNow(core, count)) {
    answerAll(core, count);
    return;
  }
  if (
    count.isSurvivorSetKnown === false ||
    count.survivors.length > 0 ||
    count.occupied.some((state) => state.kind === "stuck")
  ) {
    first.askAgain();
  }
}
