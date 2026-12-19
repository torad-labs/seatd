import { resolveWorkDir } from "@seatd/client/working-directory";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  parseSeatKind,
  parseSeatTagEntries,
  type SeatClassificationInput,
} from "@seatd/protocol/seat-classification";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

/*
 * Ergonomic CLI flag builders for `spawn`, `logOutput`, `waitFor`, and `signalChannel`, preserving `< request.json`
 * stdin mode whenever no operands or flags are given on the command line.
 */

interface TerminalToolInvocation {
  readonly name: "spawn" | "respawn" | "logOutput" | "waitFor" | "signalChannel";
  readonly inlineArgs?: JsonObject | undefined;
  readonly classification?: SeatClassificationInput | undefined;
}

function buildSpawn(tokens: CommandTokens): Result<TerminalToolInvocation, string> {
  const rawKind = tokens.values.get("--kind");
  const isEphemeral = tokens.switches.has("--ephemeral");
  const rawTags = tokens.repeatedValues.get("--tag");
  if (rawKind === undefined && !isEphemeral && rawTags === undefined) {
    return ok({ name: "spawn" });
  }
  const classification: {
    kind?: SeatClassificationInput["kind"];
    isEphemeral?: boolean;
    tags?: Readonly<Record<string, string>>;
  } = {};
  if (rawKind !== undefined) {
    const kind = parseSeatKind(rawKind);
    if (!kind.ok) {
      return err(`--kind: ${kind.error.reason}`);
    }
    classification.kind = kind.value;
  }
  if (isEphemeral) {
    classification.isEphemeral = true;
  }
  if (rawTags !== undefined) {
    const tags = parseSeatTagEntries(rawTags);
    if (!tags.ok) {
      return err(`--tag: ${tags.error.reason}`);
    }
    classification.tags = tags.value;
  }
  return ok({ name: "spawn", classification });
}

function parseMaxBytes(
  rawMaxBytes: string | undefined,
  hasPath: boolean,
): Result<number | undefined, string> {
  if (rawMaxBytes === undefined) {
    return ok(undefined);
  }
  if (!hasPath) {
    return err("--max-bytes requires a log path");
  }
  const parsed = Number(rawMaxBytes);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return err("--max-bytes must be a positive integer");
  }
  return ok(parsed);
}

function buildLogOutput(tokens: CommandTokens, cwd: string): Result<TerminalToolInvocation, string> {
  const isOff = tokens.switches.has("--off");
  const rawMaxBytes = tokens.values.get("--max-bytes");
  if (tokens.operands.length === 0 && !isOff && rawMaxBytes === undefined) {
    return ok({ name: "logOutput" });
  }
  if (tokens.operands.length === 0) {
    return err("logOutput flags require <seat>");
  }
  if (tokens.operands.length > 2) {
    return err(`unexpected argument ${tokens.operands[2] ?? ""}`);
  }
  const [seat = "", rawPath] = tokens.operands;
  if (isOff && rawPath !== undefined) {
    return err("--off cannot be combined with a log path");
  }
  const maxBytes = parseMaxBytes(rawMaxBytes, rawPath !== undefined);
  if (!maxBytes.ok) {
    return maxBytes;
  }
  return ok({
    name: "logOutput",
    inlineArgs: {
      seat,
      ...(rawPath !== undefined && { path: resolveWorkDir({ path: rawPath, cwd }) }),
      ...(maxBytes.value !== undefined && { maxBytes: maxBytes.value }),
    },
  });
}

function buildWaitFor(tokens: CommandTokens): Result<TerminalToolInvocation, string> {
  const rawTimeout = tokens.values.get("--timeout");
  if (tokens.operands.length === 0 && rawTimeout === undefined) {
    return ok({ name: "waitFor" });
  }
  if (tokens.operands.length === 0) {
    return err("--timeout requires <channel>");
  }
  if (tokens.operands.length > 1) {
    return err(`unexpected argument ${tokens.operands[1] ?? ""}`);
  }
  const [channel = ""] = tokens.operands;
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    const parsed = parseDurationMs(rawTimeout, "--timeout");
    if (!parsed.ok) {
      return parsed;
    }
    timeoutMs = parsed.value;
  }
  return ok({
    name: "waitFor",
    inlineArgs: {
      channel,
      ...(timeoutMs !== undefined && { timeoutMs }),
    },
  });
}

function buildSignalChannel(tokens: CommandTokens): Result<TerminalToolInvocation, string> {
  if (tokens.operands.length === 0) {
    return ok({ name: "signalChannel" });
  }
  if (tokens.operands.length > 1) {
    return err(`unexpected argument ${tokens.operands[1] ?? ""}`);
  }
  const [channel = ""] = tokens.operands;
  return ok({ name: "signalChannel", inlineArgs: { channel } });
}

type TerminalToolName = "spawn" | "logOutput" | "waitFor" | "signalChannel";

function isTerminalToolName(name: string): name is TerminalToolName {
  return name === "spawn" || name === "logOutput" || name === "waitFor" || name === "signalChannel";
}

function buildTerminalTool(
  name: TerminalToolName,
  tokens: CommandTokens,
  cwd: string,
): Result<TerminalToolInvocation, string> {
  if (name === "spawn") {
    return buildSpawn(tokens);
  }
  if (name === "logOutput") {
    return buildLogOutput(tokens, cwd);
  }
  if (name === "waitFor") {
    return buildWaitFor(tokens);
  }
  return buildSignalChannel(tokens);
}

export type { TerminalToolInvocation };
export {
  buildLogOutput,
  buildSignalChannel,
  buildSpawn,
  buildTerminalTool,
  buildWaitFor,
  isTerminalToolName,
};
