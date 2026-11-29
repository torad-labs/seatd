import { CANONICAL_GRID_SIZE } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { newSeatNameRefusal, type SeatName } from "#kernel/seat-name.ts";
import { buildSeatSearchPath } from "./provider-trust.policy.ts";
import type { SeatRecord, SpawnRequest } from "./seat.types.ts";
import { admit, prepareAdmission } from "./seat-admission.service.ts";
import type { SeatCore, SeatGeneration, SeatRuntime } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { stopForDrain } from "./seat-drain.service.ts";
import { launchOf } from "./seat-launch-tag.policy.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { namesOfSeat } from "./seat-names.service.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";
import type { SpawnedSeat, SpawnFailure } from "./seat-service-deps.port.ts";
import { errorReasonOf, failSpawnedAttempt, retryScopeStop } from "./seat-spawn-cleanup.service.ts";
import { copyToLog, openSpawnLog } from "./seat-spawn-output.service.ts";
import {
  capRefusalOf,
  containmentEnvOf,
  prepareScope,
  recordRecoveryScope,
} from "./seat-spawn-scope.service.ts";
import { buildSpawnEnv } from "./spawn-env.policy.ts";

/** The cause a parser that rejected a chunk ends the episode with, the legacy's (`events/SeatAttach.kt:123,652-667`). */
const SCREEN_WRITE_FAILED_CAUSE = "screen_write_failed";

/** What a launched process needs beside its generation: the seat's token, and the scope it runs in. */
interface LaunchContext {
  readonly token: string;
  readonly scope: ScopeLaunch | undefined;
}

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

function trackSpawn(core: SeatCore, seat: SeatName, attempt: Promise<unknown>): void {
  const pending = core.spawnsInFlight.get(seat) ?? new Set<Promise<unknown>>();
  core.spawnsInFlight.set(seat, pending);
  pending.add(attempt);
  const forget = (): void => {
    pending.delete(attempt);
    if (pending.size === 0 && core.spawnsInFlight.get(seat) === pending) {
      core.spawnsInFlight.delete(seat);
    }
  };
  void attempt.then(forget, forget);
}

/**
 * The arguments the process starts with: the spawn's, and for a harness that names its sessions by an argument the
 * seat's name, so the session is called what the seat is (33-session-names.md section 3). A pipe seat's caller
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

/**
 * Starts the seat's process in its scope. The seat stays `spawning` until the launcher answers, which a
 * held terminal does in a later turn. A launcher that refuses fails the spawn and stops the scope.
 */
async function launchProcess(
  generation: SeatGeneration,
  request: SpawnRequest,
  context: LaunchContext,
): Promise<Result<SeatProcess, SpawnFailure>> {
  const { core, seat } = generation;
  const { deps } = core;
  const { scope } = context;
  const record = deps.registry.get(seat);
  if (record === undefined) {
    throw new Error(`seat ${seat} vanished between admission and launch`);
  }
  const env = buildSpawnEnv({
    seatName: seat,
    callerEnv: withoutNames(request.env, request.unsetEnv),
    seatToken: context.token,
    model: request.model,
    trustedSearchPath: buildSeatSearchPath(deps.trust, request.env),
    envDenylist: deps.limits.envDenylist,
    containment: containmentEnvOf(deps.scopes, scope),
  });
  // A pipe seat's caller starts its process; every other seat starts on a terminal (32-pipe-seats.md).
  const launcher = generation.runtime.external?.launcher ?? deps.launcher;
  const args = launchArgsOf(generation, { request, record, env });
  const launched = await launcher.spawn({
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
  });
  if (launched.ok) {
    // What `seatInfo`, `status` and attach say the seat runs: the argv as executed, from when it started.
    generation.runtime.launched = { argv: [record.executable, ...args], startedAt: deps.clock.now() };
    return launched;
  }
  dispatch(generation, { kind: "spawnFailed", reason: launched.error.reason });
  if (scope !== undefined) {
    retryScopeStop(core, { scope: scope.scope, seat, context: "spawn cleanup" });
  }
  return err({ kind: "launchFailed", reason: launched.error.reason });
}

/** Everything after the process exists: announce it, listen to it, and run the machine's success path. */
function finishLaunch(
  generation: SeatGeneration,
  seatProcess: SeatProcess,
  context: LaunchContext,
): Result<SpawnedSeat, SpawnFailure> {
  const { core, seat, runtime } = generation;
  const scope: ScopeName | undefined = context.scope?.scope;
  // The new episode exists only once its process does, so events hears of it here and not at admission: a launch
  // that fails leaves the predecessor's retained exit in place, and a raw attach admitted before that exit still
  // hears it. The notice goes before the process is listened to, so it reaches events before the process's output.
  core.deps.notices.started(seat);
  runtime.process = seatProcess;
  try {
    dispatch(generation, {
      kind: "spawnSucceeded",
      at: core.deps.clock.monotonicMs(),
      pid: seatProcess.pid,
      scope,
    });
  } catch (bookkeepingError) {
    // A throw from the episode's stamp, the screen or an extension leaves this attempt's child running. Stop and
    // reap only it before the spawn answers (`server/Dispatch.kt:688-696`); its exit settles the kill it asks for.
    const reason = errorReasonOf(bookkeepingError);
    failSpawnedAttempt(generation, { scope, reason });
    listen(generation, seatProcess);
    return err({ kind: "launchFailed", reason });
  }
  // Once the screen is open, as for an adopted seat: the launcher keeps what the process printed before this.
  listen(generation, seatProcess);
  // A drain that began while the launcher was answering found this seat still spawning, so it neither stamped nor
  // stopped it. It ends now as the others did. A handover waits for spawns in flight, and hands this seat over too.
  if (core.isDraining && !core.isHandingOver) {
    stopForDrain(generation);
  }
  return ok({
    seat,
    pid: seatProcess.pid,
    token: context.token,
    extensionFields: runtime.extensionFields,
    episode: core.deps.registry.get(seat)?.episode,
  });
}

async function launch(
  core: SeatCore,
  request: SpawnRequest,
  runtime: SeatRuntime,
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  const { seat } = request;
  const { token } = runtime;
  if (token === undefined) {
    throw new Error(`seat ${seat} was admitted without a token`);
  }
  const generation: SeatGeneration = { core, seat, runtime };
  if (
    request.recoveryAttempt !== undefined &&
    core.deps.isRecoveryPending?.(seat, request.recoveryAttempt) !== true
  ) {
    const reason = "automatic restoration is no longer the current pending attempt";
    dispatch(generation, { kind: "spawnFailed", reason });
    return err({ kind: "launchFailed", reason });
  }
  const logged = openSpawnLog(generation, request);
  if (!logged.ok) {
    return logged;
  }
  const prepared = prepareScope(generation, request);
  if (!prepared.ok) {
    return prepared;
  }
  const context: LaunchContext = { token, scope: prepared.value };
  try {
    recordRecoveryScope(generation, request, { scope: context.scope });
  } catch (error) {
    const reason = errorReasonOf(error);
    dispatch(generation, { kind: "spawnFailed", reason });
    return err({ kind: "launchFailed", reason });
  }
  const launched = await launchProcess(generation, request, context);
  if (!launched.ok) {
    return launched;
  }
  return finishLaunch(generation, launched.value, context);
}

async function spawnOnce(
  core: SeatCore,
  request: SpawnRequest,
  external: ExternalLaunch | undefined,
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  if (core.isDraining) {
    return err({ kind: "shuttingDown" });
  }
  // Every launch passes here, a declared start's too, so no live seat has a name a new seat may not.
  const refusal = newSeatNameRefusal(request.seat, core.deps.limits.nameMaxBytes);
  if (refusal !== undefined) {
    return err({ kind: "nameRefused", refusal });
  }
  // A seat's caps are judged before anything is minted, so a refused spawn leaves no trace.
  const capRefusal = capRefusalOf(request, core.deps);
  if (capRefusal !== undefined) {
    return err(capRefusal);
  }
  await prepareAdmission(core, request.seat, { adoptedScope: external?.scope?.scope });
  const admitted = admit(core, request, { external });
  if (!admitted.ok) {
    return admitted;
  }
  return launch(core, request, admitted.value.runtime);
}

/** The hot path: feed the screen, write its replies straight back, never await (10-hot-path-and-performance.md). */
export function listen(generation: SeatGeneration, seatProcess: SeatProcess): void {
  const { core, seat, runtime } = generation;
  const { clock, logger, screens } = core.deps;
  seatProcess.onData((chunk) => {
    copyToLog(generation, chunk);
    if (!runtime.isFeeding) {
      return;
    }
    let replies: Uint8Array;
    try {
      replies = screens.feed(seat, chunk);
    } catch (error) {
      // The parser rejected the chunk: the episode ends `faultTruncated` with the legacy's cause,
      // the error goes to the log, and nothing more is fed to that screen (`events/SeatAttach.kt:652-667`).
      runtime.isFeeding = false;
      logger.error("the screen parser rejected a chunk; ending the episode", {
        seat,
        parserError: String(error),
      });
      dispatch(generation, { kind: "backlogHardCap", cause: SCREEN_WRITE_FAILED_CAUSE });
      return;
    }
    if (replies.length > 0) {
      seatProcess.write(replies, "terminalReply");
    }
  });
  void seatProcess.exited.then((exit) => {
    dispatch(generation, { kind: "processExited", at: clock.monotonicMs(), exit });
  });
}

/**
 * Runs one spawn and tracks it until it answers, so `awaitSpawns` can wait on it. With `options.external` the seat is a
 * pipe seat, whose process its caller starts (32-pipe-seats.md).
 */
export function startSpawn(
  core: SeatCore,
  request: SpawnRequest,
  options: { readonly external?: ExternalLaunch | undefined } = {},
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  const attempt = spawnOnce(core, request, options.external);
  trackSpawn(core, request.seat, attempt);
  return attempt;
}

export async function awaitSpawns(core: SeatCore, seat: SeatName): Promise<boolean> {
  const pending = core.spawnsInFlight.get(seat);
  if (pending === undefined || pending.size === 0) {
    return false;
  }
  await Promise.allSettled([...pending]);
  return true;
}
