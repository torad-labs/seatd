import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { type PipeInputArguments, pipeInputResultOf } from "@seatd/protocol/verb-pipe-input";
import type { PipeModelSwitchArguments } from "@seatd/protocol/verb-pipe-model-switches";
import type { PipeReportArguments, PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { FirstLaunchBypass } from "./first-launch-bypass.service.ts";
import type { SeatService } from "./seat.service.ts";
import type { SpawnRequest } from "./seat.types.ts";
import { isRegisteringHeld, launchOf } from "./seat-pipe-launch.handler.ts";
import type { PipeEvent, PipeLaunch, PipePlan } from "./seat-pipe-launch.port.ts";
import { parsePlacement } from "./seat-placement.policy.ts";
import { spawnFailureOf, workDirFailure } from "./seat-refusals.handler.ts";

/*
 * `pipeSpawn`, `pipeReport` and `pipeInput` (docs/architecture.md): a seat whose caller starts its process and keeps its input and
 * output. `pipeSpawn` admits the seat and answers once its launch is planned, while the seat waits in `spawning`;
 * the caller starts the process and says so with `pipeReport`, which brings the seat up. With `adopt`, `pipeSpawn`
 * registers a process the caller already runs, after a restart of this daemon took its seat, and answers once the
 * seat is up again.
 */

type PipeContext = VerbContext<PipeVerbPorts>;

function switchJsonOf(entry: NonNullable<PipePlan["modelSwitch"]>): JsonObject {
  let modelSwitch: JsonObject = {
    prefix: entry.prefix,
    translator: entry.translator,
    standInFlag: entry.standInFlag,
  };
  if (entry.translatorArgs !== undefined && entry.translatorArgs.length > 0) {
    modelSwitch = { ...modelSwitch, translatorArgs: [...entry.translatorArgs] };
  }
  return modelSwitch;
}

function runPipeModelSwitches(context: PipeContext, args: PipeModelSwitchArguments): Promise<VerbReply> {
  const executable = parseAbsolutePath(args.provider);
  if (!executable.ok) {
    return Promise.resolve({
      kind: "refused",
      failure: { code: "MALFORMED", reason: "invalid provider path" },
    });
  }
  const routes = context.features.seats.pipes.switchesOf(executable.value);
  return Promise.resolve({ kind: "reply", result: { modelSwitches: routes.map(switchJsonOf) } });
}

function planResult(
  plan: PipePlan,
  bypass: { readonly isBypassed: boolean; readonly bypassArgs?: readonly string[] | undefined },
): JsonObject {
  let result: JsonObject = { seat: plan.seat, token: plan.token, argv: [...plan.argv], env: { ...plan.env } };
  if (plan.pipeUsage !== undefined) {
    result = { ...result, pipeUsage: plan.pipeUsage };
  }
  if (plan.scope !== undefined) {
    result = { ...result, scope: plan.scope };
  }
  if (plan.modelSwitch !== undefined) {
    result = { ...result, modelSwitch: switchJsonOf(plan.modelSwitch) };
  }
  if (plan.modelSwitches !== undefined && plan.modelSwitches.length > 0) {
    result = { ...result, modelSwitches: plan.modelSwitches.map((entry) => switchJsonOf(entry)) };
  }
  // Last, and only when the launch matched a session's pending bypass: a launcher built before it leaves the field out.
  if (bypass.isBypassed) {
    result = {
      ...result,
      firstLaunchBypass: true,
      ...(bypass.bypassArgs !== undefined && { bypassArgs: [...bypass.bypassArgs] }),
    };
  }
  return result;
}

/** The spawn a pipe seat goes through: no environment, labels or terminal of its caller's reach the daemon. */
function requestOf(
  context: PipeContext,
  args: PipeSpawnArguments,
  seat: SeatName,
): Result<SpawnRequest, WireFailure> {
  const provider = parseAbsolutePath(args.provider);
  if (!provider.ok) {
    return err({ code: "MALFORMED", reason: "pipeSpawn provider must be an absolute path" });
  }
  const workDir = parseAbsolutePath(args.workDir);
  if (!workDir.ok) {
    return err(workDirFailure());
  }
  const placement = parsePlacement(args);
  if (!placement.ok) {
    return err({ code: "MALFORMED", reason: placement.error });
  }
  return ok({
    seat,
    provider: provider.value,
    workDir: workDir.value,
    episodeLabel: undefined,
    extraArgs: args.extraArgs,
    env: {},
    model: undefined,
    labels: NO_LABELS,
    requester: context.principal,
    kind: args.kind,
    isEphemeral: args.isEphemeral,
    tags: args.tags,
    ...placement.value,
  });
}

/** The plan a process its caller already runs is answered with: it starts nothing, so it spends no bypass. */
const NOT_BYPASSED = { isBypassed: false } as const;

/**
 * The plan as the reply, with a session's pending bypass spent on it when the launch matched one. The fact is
 * consumed where the plan goes out, so a spawn refused before any plan was answered leaves it held
 * (docs/architecture.md section 3). A registration again after a restart launches nothing: its program runs already, with
 * the argv it started with, so the fact stays held for the session's next launch.
 */
async function plannedReply(
  context: PipeContext,
  args: PipeSpawnArguments,
  launch: PipeLaunch,
): Promise<VerbReply> {
  if (args.adopt !== undefined) {
    return { kind: "reply", result: planResult(await launch.planned, NOT_BYPASSED) };
  }
  const bypass = context.features.firstLaunchBypass.takePlanFor({
    provider: args.provider,
    hostSession: args.hostSession,
    args: args.extraArgs,
  });
  return { kind: "reply", result: planResult(await launch.planned, bypass) };
}

async function runPipeSpawn(context: PipeContext, args: PipeSpawnArguments): Promise<VerbReply> {
  const { seats } = context.features;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const request = requestOf(context, args, seat.value);
  if (!request.ok) {
    return { kind: "refused", failure: request.error };
  }
  const launch = await launchOf(seats.pipes, args, {
    seat: seat.value,
    requester: context.principal,
    connectionLost: context.connectionLost,
  });
  if (!launch.ok) {
    return { kind: "refused", failure: launch.error };
  }
  if (!("external" in launch.value)) {
    return { kind: "reply", result: planResult(launch.value, NOT_BYPASSED) };
  }
  const spawning = seats.spawn(request.value, {
    external: { ...launch.value.external, hostSession: args.hostSession },
    connectionLost: context.connectionLost,
  });
  if (args.adopt !== undefined) {
    // The process runs already, so the seat is up once the spawn answers.
    const spawned = await spawning;
    if (!spawned.ok) {
      return { kind: "refused", failure: spawnFailureOf(spawned.error) };
    }
    return await plannedReply(context, args, launch.value);
  }
  // The seat waits in `spawning` for the caller's report once the plan is out, so the plan is the answer. A spawn
  // refused before its launch was planned answers first, and is the refusal.
  const first = await Promise.race([
    launch.value.planned.then((plan) => ({ kind: "planned", plan }) as const),
    spawning.then((answer) => ({ kind: "answered", answer }) as const),
  ]);
  if (first.kind === "answered" && !first.answer.ok) {
    return { kind: "refused", failure: spawnFailureOf(first.answer.error) };
  }
  return await plannedReply(context, args, launch.value);
}

function eventOf(args: PipeReportArguments): PipeEvent {
  const { event } = args;
  if (event.kind === "exited") {
    return { kind: "exited", exit: { code: event.code, signal: event.signal } };
  }
  return event;
}

async function runPipeReport(context: PipeContext, args: PipeReportArguments): Promise<VerbReply> {
  const { seats } = context.features;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const event = eventOf(args);
  const reported = seats.pipes.report(seat.value, {
    token: args.token,
    event,
    ...(args.replacement !== undefined && { replacement: args.replacement }),
    connectionLost: context.connectionLost,
  });
  if (!reported.ok) {
    return { kind: "refused", failure: { code: "UNKNOWN_SEAT", reason: reported.error } };
  }
  if (event.kind !== "started") {
    return { kind: "reply", result: {} };
  }
  // The report settles the launch; the seat is up once its spawn has answered.
  await seats.awaitSpawns(seat.value);
  if (!seats.isAlive(seat.value)) {
    return {
      kind: "refused",
      failure: { code: "SPAWN_FAILED", reason: `pipe seat ${seat.value} did not come up` },
    };
  }
  return { kind: "reply", result: {} };
}

/**
 * The launcher's ask for the next line its program is to read, held until there is one or the hold passes, and its
 * word that it wrote the last one (seat-pipe-input.service.ts).
 */
async function runPipeInput(context: PipeContext, args: PipeInputArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const taken = await context.features.seats.pipes.inputs.takeInput(seat.value, {
    token: args.token,
    written: args.written,
    unwritten: args.unwritten,
    unwrittenReason: args.unwrittenReason,
    childId: args.childId,
    cancelScope: args.cancelScope,
    capabilities: args.capabilities,
    controlResult: args.controlResult,
    begunMessage: args.begunMessage,
    isControlReport: args.isControlReport,
    ...(args.replacement !== undefined && { replacement: args.replacement }),
    connectionLost: context.connectionLost,
  });
  if (!taken.ok) {
    return { kind: "refused", failure: { code: "UNKNOWN_SEAT", reason: taken.error } };
  }
  return { kind: "reply", result: pipeInputResultOf(taken.value) };
}

/** What the pipe verbs run against: the seat service's spawn and its pipe launches, and the sessions' pending bypass. */
export interface PipeVerbPorts {
  readonly seats: Pick<SeatService, "spawn" | "pipes" | "awaitSpawns" | "isAlive">;
  readonly firstLaunchBypass: FirstLaunchBypass;
}

export interface PipeVerbs {
  readonly pipeModelSwitches: VerbHandler<PipeModelSwitchArguments, VerbReply>;
  readonly pipeSpawn: VerbHandler<PipeSpawnArguments, VerbReply>;
  readonly pipeReport: VerbHandler<PipeReportArguments, VerbReply>;
  readonly pipeInput: VerbHandler<PipeInputArguments, VerbReply>;
}

export function pipeVerbs(features: PipeVerbPorts): PipeVerbs {
  return {
    pipeModelSwitches: handlerOf(features, { run: runPipeModelSwitches }),
    pipeSpawn: handlerOf(features, {
      run: runPipeSpawn,
      isSeatLaunch: (ports: PipeVerbPorts, args: PipeSpawnArguments): boolean =>
        !isRegisteringHeld(ports.seats.pipes, args),
    }),
    pipeReport: handlerOf(features, { run: runPipeReport }),
    pipeInput: handlerOf(features, {
      run: runPipeInput,
      endsHandedWork: ({ written, unwritten, controlResult }: PipeInputArguments): boolean =>
        written !== undefined || unwritten !== undefined || controlResult !== undefined,
    }),
  };
}
