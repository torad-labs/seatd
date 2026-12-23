import { formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { newSeatNameRefusal, type SeatName } from "#kernel/seat-name.ts";
import type { SpawnRequest } from "./seat.types.ts";
import { admit, prepareAdmission } from "./seat-admission.service.ts";
import { isCurrent, type SeatCore, type SeatGeneration, type SeatRuntime } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { stopForDrain } from "./seat-drain.service.ts";
import { bindIsolatedProcess, isolatedProcess } from "./seat-isolated-launch.service.ts";
import type { ProcessSpec, SeatProcess } from "./seat-launcher.port.ts";
import { recordLeader } from "./seat-leader-life.service.ts";
import { nativeProcess } from "./seat-native-launch.service.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import { logRefusal, refusalKindOf } from "./seat-refusal-log.service.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";
import type { SpawnedSeat, SpawnFailure } from "./seat-service-deps.port.ts";
import { shownArgvOf } from "./seat-shown-argv.policy.ts";
import {
  closeAttemptScreen,
  errorReasonOf,
  failSpawnedAttempt,
  retryScopeStop,
} from "./seat-spawn-cleanup.service.ts";
import { listen, openSpawnLog } from "./seat-spawn-output.service.ts";
import { capRefusalOf, prepareScope, recordRecoveryScope } from "./seat-spawn-scope.service.ts";

/** What a launched process needs beside its generation: the seat's token, and the scope it runs in. */
interface LaunchContext {
  readonly token: string;
  readonly scope: ScopeLaunch | undefined;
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
  // A pipe seat's caller starts its process; every other seat starts on a terminal (32-pipe-seats.md).
  const launcher = generation.runtime.external?.launcher ?? deps.launcher;
  let spec: ProcessSpec;
  let launched: Awaited<ReturnType<typeof launcher.spawn>>;
  try {
    if (request.isolation === undefined) {
      spec = nativeProcess(generation, request, { ...context, record });
    } else {
      spec = await isolatedProcess(generation, request, { scope, record });
      if (!isCurrent(generation) || deps.isolation?.isCancelled(request.isolation.resourceId) !== false) {
        throw new Error("cancelled");
      }
    }
    launched = await launcher.spawn(spec);
  } catch (error) {
    if (request.isolation === undefined) {
      throw error;
    }
    const reason = "isolated launch failed";
    dispatch(generation, { kind: "spawnFailed", reason });
    return err({ kind: "launchFailed", reason });
  }
  if (launched.ok) {
    generation.runtime.launched = {
      shownArgv: shownArgvOf(request.isolation?.argv ?? [record.executable, ...spec.args], request.session),
      startedAt: deps.clock.now(),
    };
    return launched;
  }
  dispatch(generation, { kind: "spawnFailed", reason: launched.error.reason });
  if (scope !== undefined && request.isolation === undefined) {
    retryScopeStop(core, { scope: scope.scope, seat, context: "spawn cleanup" });
  }
  return err({ kind: "launchFailed", reason: launched.error.reason });
}

/**
 * Everything after the process exists: announce it, listen to it, and run the machine's success path. Readers hear
 * none of it until the launch has answered, and a launch that answers failure was never live to them.
 */
function finishLaunch(
  generation: SeatGeneration,
  seatProcess: SeatProcess,
  context: LaunchContext,
): Result<SpawnedSeat, SpawnFailure> {
  return generation.core.facts.within(() => answerLaunch(generation, seatProcess, context));
}

/**
 * The launch's success path, tentatively: readers hear the seat went live and opened its screen only if it all holds.
 * On a throw, the screen this attempt opened was never heard of, so it closes unheard too, before the cleanup's kill.
 */
function goLive(generation: SeatGeneration, seatProcess: SeatProcess, scope: ScopeName | undefined): void {
  const { core, seat } = generation;
  core.facts.tentatively(seat, () => {
    try {
      dispatch(generation, {
        kind: "spawnSucceeded",
        at: core.deps.clock.monotonicMs(),
        pid: seatProcess.pid,
        scope,
      });
      bindIsolatedProcess(generation, seatProcess, scope);
    } catch (error) {
      closeAttemptScreen(generation, scope);
      throw error;
    }
  });
}

function answerLaunch(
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
  recordLeader(generation, seatProcess.pid);
  try {
    goLive(generation, seatProcess, scope);
  } catch (bookkeepingError) {
    // A throw from the episode's stamp, the screen or an extension leaves this attempt's child running. Stop and
    // reap only it before the spawn answers (`server/Dispatch.kt:688-696`); its exit settles the kill it asks for.
    const reason = errorReasonOf(bookkeepingError);
    const identity = runtime.request?.isolation;
    if (identity !== undefined) {
      core.deps.isolation?.awaitExit(identity.resourceId);
    }
    failSpawnedAttempt(generation, { scope, reason });
    listen(generation, seatProcess);
    return err({ kind: "launchFailed", reason });
  }
  // Once the screen is open, as for an adopted seat: the launcher keeps what the process printed before this.
  core.deps.notices.spawned?.(seat, {
    pid: seatProcess.pid,
    group: runtime.request?.group,
    isPipe: runtime.external !== undefined,
    requester: requesterOf(runtime),
  });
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
  let { token } = runtime;
  if (request.isolation !== undefined) {
    token = "";
  } // Internal result only; no credential exists or is restored.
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

function hasOwner(core: SeatCore, seat: SeatName): boolean {
  const key = core.keysByName.get(seat) ?? seat;
  const owner = core.deps.registry.get(key);
  return core.spawnsInFlight.has(seat) || (owner !== undefined && owner.state.kind !== "settled");
}

/** A spawn the daemon refuses: a line in the log for the refusals it tells, and the failure for the caller. */
function refused(
  core: SeatCore,
  request: SpawnRequest,
  failure: SpawnFailure,
  external: ExternalLaunch | undefined,
): Result<never, SpawnFailure> {
  const kind = refusalKindOf(failure);
  if (kind !== undefined) {
    logRefusal(core, { requester: request.requester, kind, adoptedScope: external?.scope?.scope });
  }
  return err(failure);
}

async function spawnOnce(
  core: SeatCore,
  request: SpawnRequest,
  external: ExternalLaunch | undefined,
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  if (core.isDraining) {
    return refused(core, request, { kind: "shuttingDown" }, external);
  }
  // A losing isolated launch must not make stop wait on a survivor scan for the incumbent.
  if (request.isolation !== undefined && hasOwner(core, request.seat)) {
    return refused(core, request, { kind: "alreadyLive", seat: request.seat }, external);
  }
  // Every launch passes here, a declared start's too, so no live seat has a name a new seat may not.
  const refusal = newSeatNameRefusal(request.seat, core.deps.limits.nameMaxBytes);
  if (refusal !== undefined) {
    return refused(core, request, { kind: "nameRefused", refusal }, external);
  }
  // A seat's caps are judged before anything is minted, so a refused spawn leaves no trace.
  const capRefusal = capRefusalOf(request, core.deps);
  if (capRefusal !== undefined) {
    return refused(core, request, capRefusal, external);
  }
  await prepareAdmission(core, request.seat, { adoptedScope: external?.scope?.scope });
  const admitted = admit(core, request, { external });
  if (!admitted.ok) {
    return refused(core, request, admitted.error, external);
  }
  const launched = await launch(core, request, admitted.value.runtime);
  if (!launched.ok) {
    // A seat admitted and not started: the holder or the pipe launcher could not start its program.
    logRefusal(core, { requester: request.requester, kind: "launchFailed" });
  }
  return launched;
}

/**
 * Who asked for this generation's launch, as a scoped subscriber's requester filter names it. A process its caller
 * registers again after a restart carries the token it ran with: that caller did not launch it, so who did is unknown.
 */
function requesterOf(runtime: SeatRuntime): string | null {
  const requester = runtime.request?.requester;
  if (requester === undefined || runtime.external?.token !== undefined) {
    return null;
  }
  return formatPrincipal(requester);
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
