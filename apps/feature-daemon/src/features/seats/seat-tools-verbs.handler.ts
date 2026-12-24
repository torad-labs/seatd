import { changedScopeFields } from "@seatd/protocol/changed-scope";
import { withExtensionFields } from "@seatd/protocol/extension-fields";
import { isolationFields } from "@seatd/protocol/isolation-summary";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { writeSeatClassificationFields } from "@seatd/protocol/seat-classification";
import { writeSeatLaunchSection } from "@seatd/protocol/seat-launch";
import type { LogOutputArguments } from "@seatd/protocol/verb-output-log";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { RespawnArguments } from "@seatd/protocol/verb-respawn";
import type { SeatProcessCheckArguments } from "@seatd/protocol/verb-seat-process-check";
import type { SignalLeaderArguments } from "@seatd/protocol/verb-signal-leader";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import {
  invalidSeatNameFailure,
  seatRunsDaemonFailure,
  seatUnknownFailure,
} from "@seatd/protocol/wire-refusals";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { launchedEpisodeField } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatService } from "./seat.service.ts";
import { initialGridOf, spawnFailureOf } from "./seat-refusals.handler.ts";

interface SeatToolsPorts {
  readonly seats: Pick<SeatService, "info" | "processCheck" | "respawn" | "logOutput" | "signalLeader">;
  readonly events: { viewerCount(seat: SeatName): number };
  /** Where a seat's turn-inbox socket is under a name it answers to; a daemon with none gives no `inboxOf`. */
  inboxOf?(name: SeatName): string | undefined;
}
type Context = VerbContext<SeatToolsPorts>;

function absolutePath(path: string | undefined): Result<AbsolutePath | undefined, WireFailure> {
  if (path === undefined) {
    return ok(undefined);
  }
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    return err({ code: "MALFORMED", reason: "A terminal path must be absolute." });
  }
  return parsed;
}

async function runSeatInfo(context: Context, args: SeatArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const seatFacts = await context.features.seats.info(seat.value);
  if (seatFacts === undefined) {
    return { kind: "refused", failure: seatUnknownFailure(args.seat) };
  }
  let foreground: JsonValue = null;
  if (seatFacts.foreground !== undefined) {
    foreground = { pid: seatFacts.foreground.pid, command: seatFacts.foreground.command };
  }
  const inbox = context.features.inboxOf?.(seat.value);
  let result: JsonObject = {
    seat: seatFacts.seat,
    state: seatFacts.state,
    pid: seatFacts.pid ?? null,
    exitCode: seatFacts.exit?.code ?? null,
    signal: seatFacts.exit?.signal ?? null,
    foreground,
    viewers: context.features.events.viewerCount(seat.value),
    remainsOnExit: seatFacts.isRetainedOnExit,
    outputLog: seatFacts.outputLog ?? null,
    // After every field a client built before it reads (19-contracts.md section 3.3).
    ...isolationFields(seatFacts.launch?.isolation),
    launch: writeSeatLaunchSection(seatFacts.launch),
  };
  if (inbox !== undefined) {
    // After the launch section (34-seat-inbox.md).
    result = { ...result, inbox };
  }
  if (seatFacts.hostSession !== undefined) {
    // The Claude Desktop session that started a pipe seat (32-pipe-seats.md).
    result = { ...result, hostSession: seatFacts.hostSession };
  }
  result = { ...result, ...writeSeatClassificationFields(seatFacts), ...changedScopeFields(seatFacts) };
  return { kind: "reply", result };
}

/** A bounded observation answers even when no current ownership can be proven; only a missing seat is an error. */
async function runSeatProcessCheck(context: Context, args: SeatProcessCheckArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const checked = await context.features.seats.processCheck({
    seat: seat.value,
    pid: args.pid,
    procStart: args.procStart,
  });
  if (checked === undefined) {
    return { kind: "refused", failure: seatUnknownFailure(args.seat) };
  }
  return {
    kind: "reply",
    result: {
      seat: checked.seat,
      pid: checked.pid,
      procStart: checked.procStart,
      state: checked.state,
      isForeground: checked.isForeground ?? null,
    },
  };
}

/**
 * One signal to the seat's leader. A seat that is not running is an unknown seat, as for every seat verb; a leader whose
 * life cannot be confirmed is an answer, `unknown`, with nothing sent, so a caller never takes silence for delivery.
 */
function runSignalLeader(context: Context, args: SignalLeaderArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const signaled = context.features.seats.signalLeader(seat.value, args.signal);
  if (!signaled.ok) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { seat: seat.value, signal: args.signal, delivery: signaled.value },
  });
}

function outputLogReply(context: Context, args: LogOutputArguments): VerbReply {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const path = absolutePath(args.path);
  if (!path.ok) {
    return { kind: "refused", failure: path.error };
  }
  const logged = context.features.seats.logOutput(seat.value, path.value, { maxBytes: args.maxBytes });
  if (!logged.ok) {
    if (logged.error.kind === "seatGone") {
      return { kind: "refused", failure: seatUnknownFailure(args.seat) };
    }
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: logged.error.reason } };
  }
  return { kind: "reply", result: { seat: seat.value, outputLog: logged.value ?? null } };
}

function runLogOutput(context: Context, args: LogOutputArguments): Promise<VerbReply> {
  return Promise.resolve(outputLogReply(context, args));
}

async function runRespawn(context: Context, args: RespawnArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const workDir = absolutePath(args.workDir);
  const outputLog = absolutePath(args.outputLog);
  if (!workDir.ok) {
    return { kind: "refused", failure: workDir.error };
  }
  if (!outputLog.ok) {
    return { kind: "refused", failure: outputLog.error };
  }
  const size = initialGridOf(args.initialGrid);
  if (!size.ok) {
    return { kind: "refused", failure: size.error };
  }
  const spawned = await context.features.seats.respawn(seat.value, {
    argv: args.argv,
    workDir: workDir.value,
    env: args.env,
    unsetEnv: args.unsetEnv,
    shouldRemainOnExit: args.shouldRemainOnExit,
    outputLog: outputLog.value,
    outputLogMaxBytes: args.outputLogMaxBytes,
    size: size.value,
    requester: context.principal,
  });
  if (!spawned.ok) {
    const failure = spawned.error;
    if (failure.kind === "seatGone") {
      return { kind: "refused", failure: seatUnknownFailure(args.seat) };
    }
    if (failure.kind === "seatRunsDaemon") {
      return { kind: "refused", failure: seatRunsDaemonFailure(args.seat) };
    }
    if (failure.kind === "pipeSeat") {
      return {
        kind: "refused",
        failure: {
          code: "BACKEND_DENIED",
          reason: `Respawn refused: ${args.seat} is a pipe seat, started by the program that keeps its input and output.`,
        },
      };
    }
    if (failure.kind === "isolatedSeat" || failure.kind === "noLastSpawn" || failure.kind === "stillEnding") {
      return {
        kind: "refused",
        failure: { code: "BACKEND_DENIED", reason: `Respawn refused: ${failure.kind}.` },
      };
    }
    return { kind: "refused", failure: spawnFailureOf(failure) };
  }
  return {
    kind: "reply",
    result: withExtensionFields(
      {
        seat: spawned.value.seat,
        pid: spawned.value.pid,
        token: spawned.value.token,
        ...launchedEpisodeField(spawned.value.episode),
      },
      spawned.value.extensionFields,
    ),
  };
}

interface SeatToolsVerbs {
  readonly seatInfo: VerbHandler<SeatArguments, VerbReply>;
  readonly seatProcessCheck: VerbHandler<SeatProcessCheckArguments, VerbReply>;
  readonly logOutput: VerbHandler<LogOutputArguments, VerbReply>;
  readonly signalLeader: VerbHandler<SignalLeaderArguments, VerbReply>;
  readonly respawn: VerbHandler<RespawnArguments, VerbReply>;
}

export function seatToolsVerbs(features: SeatToolsPorts): SeatToolsVerbs {
  return {
    seatInfo: handlerOf(features, { run: runSeatInfo }),
    seatProcessCheck: handlerOf(features, { run: runSeatProcessCheck }),
    logOutput: handlerOf(features, { run: runLogOutput }),
    signalLeader: handlerOf(features, { run: runSignalLeader }),
    respawn: handlerOf(features, { run: runRespawn, isSeatLaunch: true }),
  };
}
