import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  type PipeControlPermissionAnswer,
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

interface SetEffortCommand {
  readonly name: "setEffort";
  readonly seat: string;
  readonly effort: string;
}

interface AnswerCommand {
  readonly name: "answer";
  readonly seat: string;
  readonly toolUseId?: string | undefined;
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly annotations?: Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined;
  readonly deny?: true | undefined;
  readonly message?: string | undefined;
  /** Allows or denies one request to use a tool. An answer that has it has none of the fields above. */
  readonly permission?: PipeControlPermissionAnswer | undefined;
}

type PipeControlCommand = SetModelCommand | SetEffortCommand | AnswerCommand;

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

function buildSetEffortCommand(tokens: CommandTokens): Result<SetEffortCommand, string> {
  const seat = operandAt(tokens, 0);
  const effort = operandAt(tokens, 1).trim();
  if (effort.length === 0) {
    return err("effort must not be empty");
  }
  return ok({ name: "setEffort", seat, effort });
}

/** An answer allows with --answers (and --annotations) or denies with --deny (and --message), never a mix. */
function mixedAnswerFlags(given: {
  readonly isDeny: boolean;
  readonly hasAnswers: boolean;
  readonly hasAnnotations: boolean;
  readonly hasMessage: boolean;
}): Result<undefined, string> {
  if (given.isDeny && given.hasAnswers) {
    return err("--deny cannot be combined with --answers");
  }
  if (given.isDeny && given.hasAnnotations) {
    return err("--deny cannot be combined with --annotations");
  }
  if (!given.isDeny && given.hasMessage) {
    return err("--message is the reason a denial gives, so it needs --deny");
  }
  if (!(given.isDeny || given.hasAnswers)) {
    return err("answer requires --answers '<json>' or --deny");
  }
  return ok(undefined);
}

/** The flags that say an answer is to a request to use a tool, and not to a question. */
const PERMISSION_FLAGS = ["--request", "--fingerprint"] as const;
const PERMISSION_FORM =
  "a request to use a tool is answered with --request <id> --tool-use <id> --fingerprint <sha256> and --allow or --deny";

/** An allow or a denial of one request to use a tool, which names all of what it answers. */
function buildPermissionAnswer(
  tokens: CommandTokens,
  toolUseId: string | undefined,
): Result<PipeControlPermissionAnswer, string> {
  const requestId = tokens.values.get("--request")?.trim() ?? "";
  const fingerprint = tokens.values.get("--fingerprint")?.trim() ?? "";
  const isAllow = tokens.switches.has("--allow");
  const isDeny = tokens.switches.has("--deny");
  const message = tokens.values.get("--message");
  if (tokens.values.has("--answers") || tokens.values.has("--annotations")) {
    return err(`--answers and --annotations answer a question: ${PERMISSION_FORM}`);
  }
  if (requestId === "" || fingerprint === "") {
    return err(`${PERMISSION_FORM}; --request and --fingerprint are both needed, and neither may be empty`);
  }
  if (toolUseId === undefined) {
    return err(`${PERMISSION_FORM}; --tool-use names the tool call the request is for`);
  }
  if (isAllow === isDeny) {
    return err(`${PERMISSION_FORM}; give one of --allow and --deny, not both`);
  }
  if (isAllow && message !== undefined) {
    return err("--message is the reason a denial gives, so it needs --deny");
  }
  if (isAllow) {
    return ok({ requestId, toolUseId, fingerprint, decision: "allow" });
  }
  return ok({
    requestId,
    toolUseId,
    fingerprint,
    decision: "deny",
    ...(message !== undefined && { message }),
  });
}

function buildAnswerCommand(tokens: CommandTokens): Result<AnswerCommand, string> {
  const seat = operandAt(tokens, 0);
  const toolUseId = resolveToolUseId(tokens);
  if (!toolUseId.ok) {
    return toolUseId;
  }
  if (tokens.switches.has("--allow") || PERMISSION_FLAGS.some((flag) => tokens.values.has(flag))) {
    const permission = buildPermissionAnswer(tokens, toolUseId.value);
    if (!permission.ok) {
      return permission;
    }
    return ok({ name: "answer", seat, permission: permission.value });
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
  const mixed = mixedAnswerFlags({
    isDeny,
    hasAnswers: answers.value !== undefined,
    hasAnnotations: annotations.value !== undefined,
    hasMessage: message !== undefined,
  });
  if (!mixed.ok) {
    return err(mixed.error);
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
  name: "setModel" | "setEffort" | "answer",
  tokens: CommandTokens,
): Result<PipeControlCommand, string> {
  if (name === "setModel") {
    return buildSetModelCommand(tokens);
  }
  if (name === "setEffort") {
    return buildSetEffortCommand(tokens);
  }
  return buildAnswerCommand(tokens);
}

/** A failed call is unsupported only when the daemon cannot take the verb at all; any other failure is a refusal. */
function pipeControlFailureStatus(isVerbAdvertised: boolean): "unsupported" | "refused" {
  if (isVerbAdvertised) {
    return "refused";
  }
  return "unsupported";
}

type PipeControlAnsweredStatus = "unsupported" | "not-pending" | "uncertain";

/** The `error` a status the daemon answered with is printed as: a code, as every other `error` is. */
const PIPE_CONTROL_ERROR_CODES: Readonly<Record<PipeControlAnsweredStatus, string>> = {
  unsupported: "UNSUPPORTED",
  "not-pending": "NOT_PENDING",
  uncertain: "UNCERTAIN",
};

export type { PipeControlAnsweredStatus, PipeControlCommand };
export { buildPipeControlCommand, PIPE_CONTROL_ERROR_CODES, pipeControlFailureStatus };
