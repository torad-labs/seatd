import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { BOUNDED_OUTPUT_LOG_CAPABILITY } from "@seatd/protocol/output-log-path";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  parseSeatTags,
  SEAT_CLASSIFICATION_CAPABILITY,
  type SeatClassificationInput,
} from "@seatd/protocol/seat-classification";
import { SEAT_GROUPS_CAPABILITY } from "@seatd/protocol/seat-placement";
import {
  SPAWN_DETACHED_CAPABILITY,
  SPAWN_GRID_CAPABILITY,
  SPAWN_OPTIONS_CAPABILITY,
} from "@seatd/protocol/spawn-options";
import {
  readSignalChannelResult,
  readWaitForResult,
  type SignalChannelResult,
  type WaitForResult,
} from "@seatd/protocol/verb-channels";
import { type LogOutputResult, readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { readSpawnResult, type SpawnResult } from "@seatd/protocol/verb-results-spawn";
import { WORK_LABEL_CAPABILITY } from "@seatd/protocol/work-label";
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

/** Why each unadvertised capability refuses the request before it is sent. */
const UNADVERTISED = {
  boundedLog: "the daemon does not advertise bounded-output-log; the operation was not sent",
  detached: "the daemon does not advertise spawn-detached; the launch was not sent",
  grid: "the daemon does not advertise spawn-grid; the operation was not sent",
  options: "the daemon does not advertise spawn-options; the launch was not sent",
  groups: "the daemon does not advertise seat-groups; the launch was not sent",
  work: "the daemon does not advertise work-label; the launch was not sent",
  classification: "the daemon does not advertise seat-classification; the launch was not sent",
} as const;

function isSent(args: JsonObject, field: string): boolean {
  return args[field] !== undefined && args[field] !== null;
}

/**
 * The refusal for a request whose meaning an older daemon would silently drop, because the authenticated
 * connection does not advertise the capability that carries it; undefined when the daemon reads all of it.
 */
function unadvertisedCapability(
  context: CommandContext,
  request: { readonly name: TerminalCommand["name"]; readonly args: JsonObject },
): keyof typeof UNADVERTISED | undefined {
  const { name, args } = request;
  const isLaunch = name === "spawn" || name === "respawn";
  const isBoundedLog =
    (isLaunch && isSent(args, "outputLogMaxBytes")) || (name === "logOutput" && isSent(args, "maxBytes"));
  const isExtendedLaunch =
    name === "respawn" ||
    (name === "spawn" && ["remainOnExit", "unsetEnv", "outputLog"].some((field) => isSent(args, field)));
  // In order: the first capability a request needs and the daemon lacks is the one its refusal names.
  const needs: readonly (readonly [boolean, string, keyof typeof UNADVERTISED])[] = [
    [isBoundedLog, BOUNDED_OUTPUT_LOG_CAPABILITY, "boundedLog"],
    [isLaunch && (isSent(args, "cols") || isSent(args, "rows")), SPAWN_GRID_CAPABILITY, "grid"],
    [isExtendedLaunch, SPAWN_OPTIONS_CAPABILITY, "options"],
    [isLaunch && (isSent(args, "group") || isSent(args, "limits")), SEAT_GROUPS_CAPABILITY, "groups"],
    [name === "spawn" && isSent(args, "work"), WORK_LABEL_CAPABILITY, "work"],
    [
      name === "spawn" && (isSent(args, "kind") || isSent(args, "ephemeral") || isSent(args, "tags")),
      SEAT_CLASSIFICATION_CAPABILITY,
      "classification",
    ],
    [isLaunch, SPAWN_DETACHED_CAPABILITY, "detached"],
  ];
  const missing = needs.find(
    ([isNeeded, capability]) => isNeeded && !context.client.hasCapability(capability),
  );
  return missing?.[2];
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
  const unadvertised = unadvertisedCapability(context, request);
  if (unadvertised !== undefined) {
    return reportFailure(context.report, {
      failure: { exitCode: EXIT_CODE.refused, error: "MALFORMED", reason: UNADVERTISED[unadvertised] },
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
  const combined = new Map<string, JsonObject[string]>();
  if (existing !== undefined && existing !== null) {
    if (!isJsonObjectValue(existing)) {
      return err("tags in request JSON must be an object");
    }
    for (const [key, value] of Object.entries(existing)) {
      combined.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    combined.set(key, value);
  }
  const validated = parseSeatTags(Object.fromEntries(combined));
  if (!validated.ok) {
    return err(validated.error.reason);
  }
  return ok(Object.fromEntries(Object.entries(validated.value ?? {})));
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
