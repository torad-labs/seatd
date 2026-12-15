import { CANONICAL_GRID_SIZE } from "#kernel/grid-size.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatRecord, SpawnRequest } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import type { ProcessSpec, SeatProcess } from "./seat-launcher.port.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";

async function isolatedProcess(
  generation: SeatGeneration,
  request: SpawnRequest,
  context: { readonly scope: ScopeLaunch | undefined; readonly record: SeatRecord },
): Promise<ProcessSpec> {
  const {
    seat,
    core: { deps },
    runtime,
  } = generation;
  const { scope, record } = context;
  const identity = request.isolation;
  const service = deps.isolation;
  if (!(identity && service && scope) || runtime.external !== undefined) {
    throw new Error("isolation unavailable");
  }
  await service.provision(identity);
  if (!isCurrent(generation)) {
    throw new Error("stale generation");
  }
  const program = service.program(identity, scope.scope);
  if (!program && identity.isolationMode !== "ephemeral") {
    throw new Error("missing sandbox");
  }
  const placement = scope.isolatedEnv ?? scope.env;
  const executable = program?.executable ?? record.executable;
  return {
    executable,
    args: program?.args ?? request.extraArgs,
    cwd: runtime.workDir,
    env: { ...(program?.env ?? request.env), ...placement },
    size: request.size ?? CANONICAL_GRID_SIZE,
    scope: { ...scope, argvPrefix: scope.isolatedPrefix?.(executable) ?? scope.argvPrefix },
    owner: {
      seat,
      token: "",
      isShell: record.isShell,
      isolation: identity,
      shouldRemainOnExit: request.shouldRemainOnExit,
    },
  };
}

function bindIsolatedProcess(
  generation: SeatGeneration,
  child: SeatProcess,
  scope: ScopeName | undefined,
): void {
  const {
    runtime,
    core: { deps },
    seat,
  } = generation;
  const identity = runtime.request?.isolation;
  if (identity === undefined) {
    return;
  }
  const episodeId = deps.registry.get(seat)?.episode;
  if (episodeId === undefined || !isCurrent(generation) || !deps.isolation) {
    throw new Error("missing isolated episode");
  }
  const { resourceId } = identity;
  const wasCancelled = deps.isolation.isCancelled(resourceId);
  deps.isolation.activate({
    resourceId,
    episodeId,
    scopeName: scope,
    launchSeat: seat,
    holderInstance: child.holderInstance,
    holderTerminalId: child.holderTerminalId,
  });
  if (wasCancelled) {
    throw new Error("cancelled");
  }
}

export { bindIsolatedProcess, isolatedProcess };
