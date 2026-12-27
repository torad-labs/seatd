import { CANONICAL_GRID_SIZE } from "#kernel/grid-size.ts";
import { buildSeatSearchPath } from "./provider-trust.policy.ts";
import type { SeatRecord, SpawnRequest } from "./seat.types.ts";
import type { SeatGeneration } from "./seat-core.service.ts";
import { launchOf } from "./seat-launch-tag.policy.ts";
import type { ProcessSpec } from "./seat-launcher.port.ts";
import { namesOfSeat } from "./seat-names.service.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";
import { containmentEnvOf } from "./seat-spawn-scope.service.ts";
import { buildSpawnEnv } from "./spawn-env.policy.ts";

/**
 * The caller's environment without the names a spawn unsets. The daemon's own names, the seat's identity, its
 * PATH and a capped seat's bus, are set after this, so no spawn can unset them.
 */
function withoutNames(
  env: Readonly<Record<string, string>>,
  names: readonly string[] | undefined,
): Readonly<Record<string, string>> {
  if (names === undefined || names.length === 0) {
    return env;
  }
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));
}

/**
 * The arguments the process starts with: the spawn's, and for a harness that names its sessions by an argument the
 * seat's name, so the session is called what the seat is (docs/architecture.md section 3). A pipe seat's caller
 * chose its program's arguments, so they are its own.
 */
function launchArgsOf(
  generation: SeatGeneration,
  started: {
    readonly request: SpawnRequest;
    readonly record: SeatRecord;
    readonly env: Readonly<Record<string, string>>;
  },
): readonly string[] {
  const { request, record, env } = started;
  const named = generation.core.deps.launchArguments;
  if (named === undefined || generation.runtime.external !== undefined) {
    return request.extraArgs;
  }
  return named({
    seat: generation.seat,
    executable: record.executable,
    isShell: record.isShell,
    args: request.extraArgs,
    session: request.session,
    workDir: generation.runtime.workDir,
    env,
    names: namesOfSeat(generation.core, generation.seat),
  });
}

function nativeProcess(
  generation: SeatGeneration,
  request: SpawnRequest,
  context: { readonly token: string; readonly scope: ScopeLaunch | undefined; readonly record: SeatRecord },
): ProcessSpec {
  const {
    core: { deps },
    seat,
  } = generation;
  const { record, scope } = context;
  const env = buildSpawnEnv({
    seatName: seat,
    callerEnv: withoutNames(request.env, request.unsetEnv),
    seatToken: context.token,
    model: request.model,
    trustedSearchPath: buildSeatSearchPath(deps.trust, request.env),
    envDenylist: deps.limits.envDenylist,
    containment: containmentEnvOf(deps.scopes, scope),
  });
  const args = launchArgsOf(generation, { request, record, env });
  return {
    executable: record.executable,
    args,
    cwd: generation.runtime.workDir,
    env,
    size: request.size ?? CANONICAL_GRID_SIZE,
    scope,
    owner: {
      seat,
      token: context.token,
      isShell: record.isShell,
      recoveryAttempt: request.recoveryAttempt,
      launch: launchOf(request),
    },
  };
}

export { nativeProcess };
