import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  parseSeatTags,
  SEAT_CLASSIFICATION_CAPABILITY,
  type SeatClassificationInput,
} from "@seatd/protocol/seat-classification";
import {
  readSignalChannelResult,
  readWaitForResult,
  type SignalChannelResult,
  type WaitForResult,
} from "@seatd/protocol/verb-channels";
import { type LogOutputResult, readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { readSpawnResult, type SpawnResult } from "@seatd/protocol/verb-results-spawn";
import type { CommandContext } from "../cli/command-context.types.ts";
import { commandInput as requestOf } from "../cli/command-input.policy.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { EXIT_CODE, usageFailure } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, type View, viewOf } from "../cli/report.service.ts";
import { launchedEpisodeWire } from "../cli/wire-json.policy.ts";
import {
  outputLogBlock,
  signaledBlock,
  spawnedBlock,
  waitedBlock,
} from "../views/terminal-tools-view.policy.ts";

type TerminalCommand = CommandOf<"spawn" | "respawn" | "logOutput" | "waitFor" | "signalChannel">;

/** Tokens enter the seat through the daemon's environment, never through CLI output. */
function spawnView(input: {
  readonly name: "spawn" | "respawn";
  readonly context: CommandContext;
}): (result: SpawnResult) => View {
  let verb: "spawned" | "respawned" = "spawned";
  if (input.name === "respawn") {
    verb = "respawned";
  }
  return (result: SpawnResult): View =>
    viewOf({
      wire: { seat: result.seat, pid: result.pid, ...launchedEpisodeWire(result) },
      out: spawnedBlock({ verb, result, look: input.context.report.looks.out }),
    });
}

function isSent(args: JsonObject, field: string): boolean {
  return args[field] !== undefined && args[field] !== null;
}

/** Whether a spawn classifies its seat, which a daemon older than seat-classification would silently drop. */
function isClassified(name: TerminalCommand["name"], args: JsonObject): boolean {
  return name === "spawn" && ["kind", "ephemeral", "tags"].some((field) => isSent(args, field));
}

/**
 * The command connects, makes its one call and exits, so a terminal it launches would be ended with its
 * connection: every launch it sends is detached, unless its caller said otherwise.
 */
function detachedLaunch(args: JsonObject): JsonObject {
  if (isSent(args, "detached")) {
    return args;
  }
  return { ...args, detached: true };
}

async function runTerminal(
  context: CommandContext,
  request: { readonly name: TerminalCommand["name"]; readonly args: JsonObject },
): Promise<number> {
  const { name, args } = request;
  if (isClassified(name, args) && !context.client.hasCapability(SEAT_CLASSIFICATION_CAPABILITY)) {
    return reportFailure(context.report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "MALFORMED",
        reason: "the daemon does not advertise seat-classification; the launch was not sent",
      },
    });
  }
  if (name === "spawn" || name === "respawn") {
    const outcome = await context.client.call(name, { args: detachedLaunch(args), read: readSpawnResult });
    return reportOutcome(context.report, { outcome, view: spawnView({ name, context }) });
  }
  const look = context.report.looks.out;
  if (name === "logOutput") {
    const outcome = await context.client.call(name, { args, read: readLogOutputResult });
    return reportOutcome(context.report, {
      outcome,
      view: (result: LogOutputResult) =>
        viewOf({
          wire: { seat: result.seat, outputLog: result.outputLog ?? null },
          out: outputLogBlock(result, look),
        }),
    });
  }
  if (name === "waitFor") {
    const outcome = await context.client.call(name, { args, read: readWaitForResult });
    return reportOutcome(context.report, {
      outcome,
      view: (result: WaitForResult) =>
        viewOf({
          wire: { channel: result.channel, signaled: result.isSignaled },
          out: waitedBlock(result, look),
        }),
    });
  }
  const outcome = await context.client.call("signalChannel", { args, read: readSignalChannelResult });
  return reportOutcome(context.report, {
    outcome,
    view: (result: SignalChannelResult) =>
      viewOf({
        wire: { channel: result.channel, woken: result.woken },
        out: signaledBlock(result, look),
      }),
  });
}

function mergeTagMaps(
  existing: JsonObject[string] | undefined,
  overrides: Readonly<Record<string, string>>,
): Result<JsonObject, string> {
  if (existing !== undefined && existing !== null && !isJsonObjectValue(existing)) {
    return err("tags in request JSON must be an object");
  }
  const validated = parseSeatTags({ ...existing, ...overrides });
  if (!validated.ok) {
    return err(validated.error.reason);
  }
  return ok({ ...validated.value });
}

function mergeSpawnClassification(
  base: JsonObject,
  overrides: SeatClassificationInput | undefined,
): Result<JsonObject, string> {
  if (overrides === undefined) {
    return ok(base);
  }
  let merged: JsonObject = base;
  if (overrides.kind !== undefined) {
    merged = { ...merged, kind: overrides.kind };
  }
  if (overrides.isEphemeral === true) {
    merged = { ...merged, ephemeral: true };
  }
  if (overrides.tags !== undefined) {
    const tags = mergeTagMaps(base.tags, overrides.tags);
    if (!tags.ok) {
      return tags;
    }
    merged = { ...merged, tags: tags.value };
  }
  return ok(merged);
}

/** The owner validates all protocol fields; the CLI only requires a JSON object and preserves its values. */
export async function terminalToolsCommand(
  command: TerminalCommand,
  context: CommandContext,
): Promise<number> {
  if (command.inlineArgs !== undefined) {
    return runTerminal(context, { name: command.name, args: command.inlineArgs });
  }
  const request = requestOf(await context.environment.readStdin());
  if (!request.ok) {
    return reportFailure(context.report, { failure: usageFailure(request.error) });
  }
  const merged = mergeSpawnClassification(request.value, command.classification);
  if (!merged.ok) {
    return reportFailure(context.report, { failure: usageFailure(merged.error) });
  }
  return runTerminal(context, { name: command.name, args: merged.value });
}
