import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

interface RecoveryScopesDeps {
  readonly recovery: Pick<SeatRecoveryRepository, "listCancelledScopes" | "scopeCleaned">;
  readonly scopes: Pick<SeatScopes, "stop">;
  readonly logger: Logger;
}

/** Scope cleanup survives both release of the terminal and a crash before the stop's acknowledgement. */
async function cleanCancelledRecoveryScopes(deps: RecoveryScopesDeps): Promise<boolean> {
  await Promise.all(
    deps.recovery.listCancelledScopes().map(async (launch): Promise<void> => {
      try {
        const outcome = await deps.scopes.stop(launch.scope);
        if (outcome === "stopped" || outcome === "gone") {
          deps.recovery.scopeCleaned(launch.attempt);
          return;
        }
        deps.logger.warn("cancelled recovery scope remains pending cleanup", { ...launch, outcome });
      } catch (error) {
        deps.logger.warn("cancelled recovery scope cleanup failed; intent retained", { ...launch, error });
      }
    }),
  );
  return deps.recovery.listCancelledScopes().length > 0;
}

export { cleanCancelledRecoveryScopes };
