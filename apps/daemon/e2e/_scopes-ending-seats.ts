import type { ProcessSpec, SeatLauncher, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import type { SeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { ScopeStopOutcome, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";

/**
 * Seat scopes and a launcher over them whose stop of a scope ends the seat launched in it, as a host's stop of a scope
 * ends what runs in it. The memory scopes stop nothing, and a sim seat ends only at SIGKILL, so a capped daemon of sim
 * seats could never settle its drain: each one waited out its 15 s shutdown deadline when a test file closed it, and
 * the file waited 10 s of that before giving up.
 */
export function scopesEndingSeats(
  scopes: SeatScopesMemory,
  launcher: SeatLauncher,
): {
  readonly scopes: Pick<SeatScopesMemory, keyof SeatScopes | "membership">;
  readonly launcher: SeatLauncher;
} {
  const inScope = new Map<ScopeName, SeatProcess>();
  return {
    scopes: {
      capabilities: scopes.capabilities,
      variables: scopes.variables,
      reclaimCommandOf: (ended: readonly ScopeName[]): string => scopes.reclaimCommandOf(ended),
      prepare: (...args: Parameters<SeatScopes["prepare"]>): ReturnType<SeatScopes["prepare"]> =>
        scopes.prepare(...args),
      stop: (scope: ScopeName): Promise<ScopeStopOutcome> => {
        inScope.get(scope)?.signal("SIGKILL");
        inScope.delete(scope);
        return scopes.stop(scope);
      },
      membership: scopes.membership,
      listSurvivors: (timeoutMs: number): ReturnType<SeatScopes["listSurvivors"]> =>
        scopes.listSurvivors(timeoutMs),
    },
    launcher: {
      spawn: async (spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> => {
        const spawned = await launcher.spawn(spec);
        if (spawned.ok && spec.scope !== undefined) {
          inScope.set(spec.scope.scope, spawned.value);
        }
        return spawned;
      },
    },
  };
}
