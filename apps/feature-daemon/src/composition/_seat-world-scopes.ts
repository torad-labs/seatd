import {
  createSeatScopesMemory,
  EVERY_CAP_HELD,
  type SeatScopesMemory,
} from "#features/seats/seat-scopes.memory.ts";
import type { ContainmentCapabilities } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";

/** The variable the world's scopes set on a seat in one, to that scope's id, as a host's containment sets its own. */
const SCOPE_VARIABLE = "SEAT_SCOPE_ID";

/** What a seat world's scopes are asked to be. */
interface WorldScopeOptions {
  /** Seats run in capped scopes, so a kill waits on the scope stop. */
  readonly isCapping?: boolean;
  /** What the scopes' host can hold. By default every cap, as Linux's. */
  readonly capabilities?: ContainmentCapabilities;
}

/** The seat world's scopes: memory ones, capping when asked, whose launches set `SCOPE_VARIABLE`. */
function worldScopes(options: WorldScopeOptions): SeatScopesMemory {
  return createSeatScopesMemory({
    isCapping: options.isCapping ?? false,
    capabilities: options.capabilities ?? EVERY_CAP_HELD,
    envOf: (scope: ScopeName) => Object.fromEntries([[SCOPE_VARIABLE, scope]]),
    variables: [SCOPE_VARIABLE],
  });
}

export type { WorldScopeOptions };
export { SCOPE_VARIABLE, worldScopes };
