import { formatPrincipal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { CapacityCount } from "./seat-capacity.policy.ts";
import { capacityCount } from "./seat-capacity.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

/*
 * What an operator reading the daemon's log finds for a refused spawn: one line per requester and refusal kind
 * each window, however many spawns that requester retries, and the count of those held back on the next line.
 * The line names the kind, the requester as the daemon spells it everywhere, and for a capacity refusal the
 * occupancy. It carries nothing the spawn asked to run: no command, arguments, environment or directory.
 */

/** How long a written line holds back that requester's further lines of the same kind. */
const REFUSAL_LOG_WINDOW_MS = 60_000;

/** The slots held against the ceiling, `N/M`, or nothing while the survivor scan has not answered how many are. */
function occupancyOf(count: CapacityCount): string | undefined {
  if (count.isSurvivorSetKnown === false) {
    return undefined;
  }
  return `${count.occupied.length + count.survivors.length}/${count.maxSeats}`;
}

/**
 * Writes the line for a refused spawn unless this requester's line of the same kind was written within the window,
 * in which case it counts the spawn as held back. `adoptedScope` is the scope the launch would have taken over, so
 * the occupancy is the one the refusal judged.
 */
function logRefusal(
  core: SeatCore,
  request: SpawnRequest,
  failure: SpawnFailure,
  adoptedScope: ScopeName | undefined,
): void {
  const requester = formatPrincipal(request.requester);
  const key = `${requester}\u0000${failure.kind}`;
  const nowMs = core.deps.clock.monotonicMs();
  const entry = core.refusalLogs.get(key);
  if (entry !== undefined && nowMs - entry.writtenAtMs < REFUSAL_LOG_WINDOW_MS) {
    entry.held += 1;
    return;
  }
  const fields: Record<string, unknown> = { kind: failure.kind, requester };
  if (failure.kind === "capacityExhausted") {
    const occupancy = occupancyOf(capacityCount(core, { adoptedScope }));
    if (occupancy !== undefined) {
      fields.occupancy = occupancy;
    }
  }
  if (entry !== undefined && entry.held > 0) {
    fields.held = entry.held;
  }
  core.refusalLogs.set(key, { writtenAtMs: nowMs, held: 0 });
  core.deps.logger.warn("a spawn was refused", fields);
}

export { logRefusal, REFUSAL_LOG_WINDOW_MS };
