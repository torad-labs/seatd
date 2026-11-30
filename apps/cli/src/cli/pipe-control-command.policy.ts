import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  type PipeControlQuestionAnnotation,
  parseAnnotations,
  parseAnswerMap,
} from "@seatd/protocol/pipe-control-fields";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";

interface SetModelCommand {
  readonly name: "setModel";
  readonly seat: string;
  readonly model: string;
}

interface AnswerCommand {
  readonly name: "answer";
  readonly seat: string;
  readonly toolUseId?: string | undefined;
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly annotations?: Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined;
  readonly deny?: true | undefined;
  readonly message?: string | undefined;
}

type PipeControlCommand = SetModelCommand | AnswerCommand;

function parseJsonFlag(raw: string, flag: string): Result<JsonValue, string> {
  try {
    const parsed: JsonValue = JSON.parse(raw);
    return ok(parsed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return err(`${flag} must be valid JSON: ${error.message}`);
    }
    throw error;
  }
}

function resolveToolUseId(tokens: CommandTokens): Result<string | undefined, string> {
  const shortFlag = tokens.values.get("--tool-use");
  const longFlag = tokens.values.get("--tool-use-id");
  if (shortFlag !== undefined && longFlag !== undefined && shortFlag !== longFlag) {
    return err("--tool-use and --tool-use-id cannot name different tool use ids");
  }
  const value = shortFlag ?? longFlag;
  if (value !== undefined && value.trim().length === 0) {
    return err("--tool-use must be a non-empty tool use id");
  }
  return ok(value?.trim());
}

function parseAnswersOption(
  raw: string | undefined,
): Result<Readonly<Record<string, string>> | undefined, string> {
  if (raw === undefined) {
    return ok(undefined);
  }
  const parsed = parseJsonFlag(raw, "--answers");
  if (!parsed.ok) {
    return parsed;
  }
  const mapped = parseAnswerMap(parsed.value, "--answers");
  if (!mapped.ok) {
    return err(mapped.error.reason);
  }
  if (mapped.value === undefined || Object.keys(mapped.value).length === 0) {
    return err("--answers must be a non-empty JSON object of question-to-answer strings");
  }
  return ok(mapped.value);
}

function parseAnnotationsOption(
  raw: string | undefined,
): Result<Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined, string> {
  if (raw === undefined) {
    return ok(undefined);
  }
  const parsed = parseJsonFlag(raw, "--annotations");
  if (!parsed.ok) {
    return parsed;
  }
  const mapped = parseAnnotations(parsed.value, "--annotations");
  if (!mapped.ok) {
    return err(mapped.error.reason);
  }
  return ok(mapped.value);
}

function buildSetModelCommand(tokens: CommandTokens): Result<SetModelCommand, string> {
  const seat = operandAt(tokens, 0);
  const model = operandAt(tokens, 1).trim();
  if (model.length === 0) {
    return err("model must not be empty");
  }
  return ok({ name: "setModel", seat, model });
}

function buildAnswerCommand(tokens: CommandTokens): Result<AnswerCommand, string> {
  const seat = operandAt(tokens, 0);
  const toolUseId = resolveToolUseId(tokens);
  if (!toolUseId.ok) {
    return toolUseId;
  }
  const isDeny = tokens.switches.has("--deny");
  const message = tokens.values.get("--message");
  const answers = parseAnswersOption(tokens.values.get("--answers"));
  if (!answers.ok) {
    return answers;
  }
  const annotations = parseAnnotationsOption(tokens.values.get("--annotations"));
  if (!annotations.ok) {
    return annotations;
  }
  if (isDeny && answers.value !== undefined) {
    return err("--deny cannot be combined with --answers");
  }
  if (!isDeny && answers.value === undefined) {
    return err("answer requires --answers '<json>' or --deny");
  }
  return ok({
    name: "answer",
    seat,
    ...(toolUseId.value !== undefined && { toolUseId: toolUseId.value }),
    ...(answers.value !== undefined && { answers: answers.value }),
    ...(annotations.value !== undefined && { annotations: annotations.value }),
    ...(isDeny && { deny: true }),
    ...(message !== undefined && { message }),
  });
}

function buildPipeControlCommand(
  name: "setModel" | "answer",
  tokens: CommandTokens,
): Result<PipeControlCommand, string> {
  if (name === "setModel") {
    return buildSetModelCommand(tokens);
  }
  return buildAnswerCommand(tokens);
}

function failureStatusOf(reason: string, capability: string): "unsupported" | "refused" {
  if (reason.includes(capability)) {
    return "unsupported";
  }
  return "refused";
}

function jsonOutputLine(payload: JsonObject): string {
  return JSON.stringify(payload);
}

export type { AnswerCommand, PipeControlCommand, SetModelCommand };
export { buildPipeControlCommand, failureStatusOf, jsonOutputLine };
