import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import {
  createSeatScopesMemory,
  EVERY_CAP_HELD,
  type SeatScopesMemory,
} from "#features/seats/seat-scopes.memory.ts";
import type { ContainmentCapabilities, SeatScopes, SurvivorScan } from "#features/seats/seat-scopes.port.ts";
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

/**
 * The seat world's scopes: memory ones, capping when asked, whose launches set `SCOPE_VARIABLE` and whose stop ends the
 * leader it holds, by `endLeader`.
 */
function worldScopes(options: WorldScopeOptions, endLeader: (pid: number) => void): SeatScopesMemory {
  return createSeatScopesMemory({
    isCapping: options.isCapping ?? false,
    capabilities: options.capabilities ?? EVERY_CAP_HELD,
    envOf: (scope: ScopeName) => Object.fromEntries([[SCOPE_VARIABLE, scope]]),
    variables: [SCOPE_VARIABLE],
    endLeader,
  });
}

/** The scopes the seat service is handed, and where the host places processes in them. */
type ServedScopes = SeatScopes & Pick<SeatScopesMemory, "membership">;

/**
 * The scopes as the seat service is handed them: every survivor scan held until `heldScan` resolves, as a slow
 * `systemctl` holds it, and processes placed by `membership` where one is given, as a host's reads over a written /proc.
 */
function servedScopes(
  scopes: SeatScopesMemory,
  seen: {
    readonly heldScan: Promise<void> | undefined;
    readonly membership: ContainmentMembership | undefined;
  },
): ServedScopes {
  const { heldScan, membership } = seen;
  let served: ServedScopes = scopes;
  if (membership !== undefined) {
    served = { ...scopes, membership };
  }
  if (heldScan === undefined) {
    return served;
  }
  return {
    ...served,
    listSurvivors: async (timeoutMs: number): Promise<SurvivorScan> => {
      await heldScan;
      return scopes.listSurvivors(timeoutMs);
    },
  };
}

export type { WorldScopeOptions };
export { SCOPE_VARIABLE, servedScopes, worldScopes };
