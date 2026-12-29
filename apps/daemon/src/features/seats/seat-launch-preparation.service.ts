import { messageOf } from "@seatd/protocol/thrown-error";
import { ok, type Result } from "#kernel/result.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { SeatGeneration } from "./seat-core.service.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";
import { failLaunch } from "./seat-spawn-cleanup.service.ts";
import { openSpawnLog } from "./seat-spawn-output.service.ts";
import { prepareScope, recordRecoveryScope } from "./seat-spawn-scope.service.ts";

/** What a launched process needs beside its generation: the seat's token, and the scope it runs in. */
interface LaunchContext {
  readonly token: string;
  readonly scope: ScopeLaunch | undefined;
}

/**
 * Everything a launch needs before its process starts: a restoration's authority to run, the seat's output log, and its
 * scope. Nothing runs yet, so a throw here, as of a store that cannot be read, only fails the launch.
 */
function prepareLaunch(
  generation: SeatGeneration,
  request: SpawnRequest,
  token: string,
): Result<LaunchContext, SpawnFailure> {
  const { core, seat } = generation;
  let scope: ScopeLaunch | undefined;
  try {
    if (
      request.recoveryAttempt !== undefined &&
      core.deps.isRecoveryPending?.(seat, request.recoveryAttempt) !== true
    ) {
      const reason = "automatic restoration is no longer the current pending attempt";
      return failLaunch(generation, { scope, reason });
    }
    const logged = openSpawnLog(generation, request);
    if (!logged.ok) {
      return logged;
    }
    const prepared = prepareScope(generation, request);
    if (!prepared.ok) {
      return prepared;
    }
    scope = prepared.value;
    recordRecoveryScope(generation, request, { scope });
    return ok({ token, scope });
  } catch (error) {
    return failLaunch(generation, { scope, reason: messageOf(error) });
  }
}

export { type LaunchContext, prepareLaunch };
