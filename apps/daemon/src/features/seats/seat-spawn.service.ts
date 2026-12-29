import { messageOf } from "@seatd/protocol/thrown-error";
import { formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { newSeatNameRefusal, type SeatName } from "#kernel/seat-name.ts";
import type { SpawnRequest } from "./seat.types.ts";
import { admit, prepareAdmission } from "./seat-admission.service.ts";
import { isCurrent, type SeatCore, type SeatGeneration, type SeatRuntime } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { stopForDrain } from "./seat-drain.service.ts";
import { type EndWaitOptions, untilCountedAgain, untilEnded } from "./seat-end-wait.service.ts";
import { bindIsolatedProcess, isolatedProcess } from "./seat-isolated-launch.service.ts";
import { type LaunchContext, prepareLaunch } from "./seat-launch-preparation.service.ts";
import type { ProcessSpec, SeatProcess } from "./seat-launcher.port.ts";
import { trackLaunch } from "./seat-launches.service.ts";
import { recordLeader } from "./seat-leader-life.service.ts";
import { nativeProcess } from "./seat-native-launch.service.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";
import { logRefusal, refusalKindOf } from "./seat-refusal-log.service.ts";
import type { SpawnedSeat, SpawnFailure } from "./seat-service-deps.port.ts";
import { shownArgvOf } from "./seat-shown-argv.policy.ts";
import { closeAttemptScreen, failLaunch, failSpawnedAttempt } from "./seat-spawn-cleanup.service.ts";
import { listen } from "./seat-spawn-output.service.ts";
import { capRefusalOf } from "./seat-spawn-scope.service.ts";

/** What a launch is given beside what it asks for. */
interface LaunchOptions {
  readonly external?: ExternalLaunch | undefined;
  /** The caller's connection: a launch that waits for the seat before it ends with its caller. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** What one attempt of a launch is given: its options, and the stop that ends it while it waits. */
type AttemptOptions = LaunchOptions & Pick<EndWaitOptions, "stopped">;

/**
 * Starts the seat's process in its scope. The seat stays `spawning` until the launcher answers, which a
 * held terminal does in a later turn. A launcher that refuses or throws fails the spawn and stops the scope; the throw,
 * which nothing here expected, then goes on to the caller.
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
  // A pipe seat's caller starts its process; every other seat starts on a terminal (docs/architecture.md).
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
    if (request.isolation !== undefined) {
      return failLaunch(generation, { scope, reason: "isolated launch failed" });
    }
    failLaunch(generation, { scope, reason: messageOf(error) });
    throw error;
  }
  if (launched.ok) {
    generation.runtime.launched = {
      shownArgv: shownArgvOf(request.isolation?.argv ?? [record.executable, ...spec.args], request.session),
      startedAt: deps.clock.now(),
    };
    return launched;
  }
  const { reason, lateEnd } = launched.error;
  return failLaunch(generation, { scope, reason, lateEnd });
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
  runtime.process = seatProcess;
  try {
    core.deps.notices.started(seat);
    recordLeader(generation, seatProcess.pid);
    goLive(generation, seatProcess, scope);
  } catch (bookkeepingError) {
    // A throw from the leader's record, the episode's stamp or the screen leaves this attempt's child
    // running. Stop and reap only it before the spawn answers (`server/Dispatch.kt:688-696`); its exit settles the kill
    // it asks for.
    const reason = messageOf(bookkeepingError);
    const identity = runtime.request?.isolation;
    if (identity !== undefined) {
      core.deps.isolation?.awaitExit(identity.resourceId);
    }
    failSpawnedAttempt(generation, { scope, reason });
    listen(generation, seatProcess);
    return err({ kind: "launchFailed", reason });
  }
  // Once the screen is open, as for an adopted seat: the launcher keeps what the process printed before this.
  core.deps.notices.spawned(seat, {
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
  const prepared = prepareLaunch(generation, request, token);
  if (!prepared.ok) {
    return prepared;
  }
  const launched = await launchProcess(generation, request, prepared.value);
  if (!launched.ok) {
    return launched;
  }
  return finishLaunch(generation, launched.value, prepared.value);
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

/**
 * Who asked for this generation's launch, as a scoped subscriber's requester filter names it. A process its caller
 * registers again after a restart carries the token it ran with: that caller did not launch it, so who did is unknown.
 */
function requesterOf(runtime: SeatRuntime): string | null {
  const requester = runtime.request?.requester;
  if (
    requester === undefined ||
    runtime.external?.token !== undefined ||
    runtime.external?.tokenDigest !== undefined
  ) {
    return null;
  }
  return formatPrincipal(requester);
}

/**
 * Everything a launch waits for before it is judged: the seat of its name to end, and the survivors of an earlier daemon
 * to be counted. A scan that has not answered, or that failed, says nothing of whether there is room, so it is waited
 * for and asked again rather than told to the caller as a full host. Where no scan can ever answer, nothing is waited for.
 */
async function untilJudgeable(
  core: SeatCore,
  request: SpawnRequest,
  options: AttemptOptions,
): Promise<Result<void, SpawnFailure>> {
  const { external, stopped, connectionLost } = options;
  await prepareAdmission(core, request.seat, { adoptedScope: external?.scope?.scope });
  const ended = await untilEnded(core, request.seat, { stopped, connectionLost });
  if (!ended.ok || core.isSurvivorSetKnown || core.survivorScanImpossible !== undefined) {
    return ended;
  }
  const counted = await untilCountedAgain(core, request.seat, { stopped, connectionLost });
  if (!counted.ok) {
    return counted;
  }
  return await untilJudgeable(core, request, options);
}

/**
 * One launch, tracked by its caller. It waits for a seat of its name that is ending, after the host was asked whether
 * that one's leader is gone and before anything is admitted.
 */
export async function spawnOnce(
  core: SeatCore,
  request: SpawnRequest,
  options: AttemptOptions,
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  const { external } = options;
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
  const judgeable = await untilJudgeable(core, request, options);
  if (!judgeable.ok) {
    return refused(core, request, judgeable.error, external);
  }
  const admitted = admit(core, request, { external });
  if (!admitted.ok) {
    return refused(core, request, admitted.error, external);
  }
  const launched = await launch(core, request, admitted.value.runtime);
  if (!launched.ok && launched.error.kind === "launchFailed") {
    logRefusal(core, {
      requester: request.requester,
      kind: "launchFailed",
      launch: { reason: launched.error.reason, isPipe: external !== undefined },
    });
  }
  return launched;
}

/**
 * Runs one spawn and tracks it until it answers, so `awaitSpawns` can wait on it. With `options.external` the seat is a
 * pipe seat, whose process its caller starts (docs/architecture.md).
 */
export function startSpawn(
  core: SeatCore,
  request: SpawnRequest,
  options: LaunchOptions = {},
): Promise<Result<SpawnedSeat, SpawnFailure>> {
  return trackLaunch(core, {
    seat: request.seat,
    launch: (stopped: AbortSignal) => spawnOnce(core, request, { ...options, stopped }),
  });
}

export type { LaunchOptions };
