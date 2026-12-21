import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import {
  annotationsJsonOf,
  type PipeControlQuestionAnnotation,
  parseAnnotations,
  parseAnswerMap,
} from "./pipe-control-fields.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { requireString, stringOrUndefined } from "./result-field-readers.ts";

/*
 * Wire shapes carried over `pipeInput` for daemon-to-launcher pipe control commands (Desktop MCP
 * `set_session_model`, pipe-local `set_model`, and `AskUserQuestion` answering) and their outcomes.
 */

/** `child-seats-changed`: the launcher shows the seats its program starts, and its ask may be answered when they change. */
const PIPE_CONTROL_CAPABILITIES = [
  "desktop-set-model",
  "pipe-set-model",
  "answer-question",
  "child-seats-changed",
] as const;
type PipeControlCapability = (typeof PIPE_CONTROL_CAPABILITIES)[number];

interface PipeDesktopSetModelCommand {
  readonly id: string;
  readonly kind: "desktopSetModel";
  readonly hostSession: string;
  readonly model: string;
}

interface PipeLocalSetModelCommand {
  readonly id: string;
  readonly kind: "pipeSetModel";
  readonly model: string;
}

interface PipeAnswerQuestionCommand {
  readonly id: string;
  readonly kind: "answerQuestion";
  readonly toolUseId?: string | undefined;
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly annotations?: Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined;
  readonly deny?: true | undefined;
  readonly message?: string | undefined;
}

type PipeControlCommand = PipeDesktopSetModelCommand | PipeLocalSetModelCommand | PipeAnswerQuestionCommand;
/**
 * Why a control command failed: `transport`, it never reached what it was for, so nothing changed; `uncertain`, it
 * did reach it but no answer came in time, so it may still take effect; `refused`, it was answered no; `not-pending`,
 * the question it answers is no longer asked.
 */
type PipeControlOutcomeErrorKind = "transport" | "uncertain" | "not-pending" | "refused";

type PipeControlOutcome =
  | {
      readonly id: string;
      readonly ok: true;
      readonly via?: "desktop" | "pipe" | undefined;
      readonly note?: string | undefined;
      readonly requestId?: string | undefined;
      readonly toolUseId?: string | undefined;
      readonly behavior?: "allow" | "deny" | undefined;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly reason: string;
      readonly errorKind?: PipeControlOutcomeErrorKind | undefined;
    };

function isPipeControlCapability(value: unknown): value is PipeControlCapability {
  const names: readonly unknown[] = PIPE_CONTROL_CAPABILITIES;
  return names.includes(value);
}

function parseCapabilities(
  value: JsonValue | undefined,
): ParseResult<readonly PipeControlCapability[] | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!Array.isArray(value)) {
    return malformed("pipeInput capabilities must be an array");
  }
  const recognized: PipeControlCapability[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return malformed("pipeInput capabilities must contain strings");
    }
    if (isPipeControlCapability(entry) && !recognized.includes(entry)) {
      recognized.push(entry);
    }
  }
  return ok(recognized);
}

function parseOutcomeErrorKind(value: JsonValue | undefined): PipeControlOutcomeErrorKind | undefined {
  if (value === "transport" || value === "uncertain" || value === "not-pending" || value === "refused") {
    return value;
  }
  return undefined;
}

function parseSuccessOutcome(fields: JsonObject, id: string): ParseResult<PipeControlOutcome> {
  const { via, note, requestId, toolUseId, behavior } = fields;
  if (via !== undefined && via !== "desktop" && via !== "pipe") {
    return malformed("pipeInput controlResult via must be desktop or pipe");
  }
  if (behavior !== undefined && behavior !== "allow" && behavior !== "deny") {
    return malformed("pipeInput controlResult behavior must be allow or deny");
  }
  return ok({
    id,
    ok: true,
    ...(via !== undefined && { via }),
    ...(typeof note === "string" && { note }),
    ...(typeof requestId === "string" && { requestId }),
    ...(typeof toolUseId === "string" && { toolUseId }),
    ...(behavior !== undefined && { behavior }),
  });
}

function parsePipeControlOutcome(value: JsonValue | undefined): ParseResult<PipeControlOutcome | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed("pipeInput controlResult must be an object");
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    return malformed("pipeInput controlResult id must be a non-empty string");
  }
  if (value.ok === true) {
    return parseSuccessOutcome(value, value.id);
  }
  if (value.ok === false) {
    if (typeof value.reason !== "string" || value.reason.length === 0) {
      return malformed("pipeInput controlResult reason must be a non-empty string");
    }
    const errorKind = parseOutcomeErrorKind(value.errorKind);
    return ok({
      id: value.id,
      ok: false,
      reason: value.reason,
      ...(errorKind !== undefined && { errorKind }),
    });
  }
  return malformed("pipeInput controlResult ok must be a boolean");
}

function pipeControlOutcomeJson(outcome: PipeControlOutcome): JsonObject {
  if (!outcome.ok) {
    return {
      id: outcome.id,
      ok: false,
      reason: outcome.reason,
      ...(outcome.errorKind !== undefined && { errorKind: outcome.errorKind }),
    };
  }
  return {
    id: outcome.id,
    ok: true,
    ...(outcome.via !== undefined && { via: outcome.via }),
    ...(outcome.note !== undefined && { note: outcome.note }),
    ...(outcome.requestId !== undefined && { requestId: outcome.requestId }),
    ...(outcome.toolUseId !== undefined && { toolUseId: outcome.toolUseId }),
    ...(outcome.behavior !== undefined && { behavior: outcome.behavior }),
  };
}

function readAnswerCommand(fields: JsonObject, id: string): ParseResult<PipeAnswerQuestionCommand> {
  const answers = parseAnswerMap(fields.answers, "pipeInput control.answers");
  if (!answers.ok) {
    return answers;
  }
  const annotations = parseAnnotations(fields.annotations, "pipeInput control.annotations");
  if (!annotations.ok) {
    return annotations;
  }
  if (fields.deny !== undefined && fields.deny !== true) {
    return malformed("pipeInput control.deny must be true");
  }
  const toolUseId = stringOrUndefined(fields, "toolUseId");
  const message = stringOrUndefined(fields, "message");
  return ok({
    id,
    kind: "answerQuestion",
    ...(toolUseId !== undefined && { toolUseId }),
    ...(answers.value !== undefined && { answers: answers.value }),
    ...(annotations.value !== undefined && { annotations: annotations.value }),
    ...(fields.deny === true && { deny: true }),
    ...(message !== undefined && { message }),
  });
}

function readPipeControlCommand(value: JsonValue): ParseResult<PipeControlCommand> {
  if (!isJsonObjectValue(value)) {
    return malformed("pipeInput control must be an object");
  }
  const id = requireString(value, "id");
  const kind = requireString(value, "kind");
  if (!id.ok) {
    return id;
  }
  if (!kind.ok) {
    return kind;
  }
  if (kind.value === "desktopSetModel") {
    const hostSession = requireString(value, "hostSession");
    const model = requireString(value, "model");
    if (!hostSession.ok) {
      return hostSession;
    }
    if (!model.ok) {
      return model;
    }
    return ok({ id: id.value, kind: "desktopSetModel", hostSession: hostSession.value, model: model.value });
  }
  if (kind.value === "pipeSetModel") {
    const model = requireString(value, "model");
    if (!model.ok) {
      return model;
    }
    return ok({ id: id.value, kind: "pipeSetModel", model: model.value });
  }
  if (kind.value === "answerQuestion") {
    return readAnswerCommand(value, id.value);
  }
  return malformed(`unknown pipeInput control kind: ${kind.value}`);
}

function pipeControlCommandJson(command: PipeControlCommand): JsonObject {
  if (command.kind === "desktopSetModel") {
    return { id: command.id, kind: command.kind, hostSession: command.hostSession, model: command.model };
  }
  if (command.kind === "pipeSetModel") {
    return { id: command.id, kind: command.kind, model: command.model };
  }
  return {
    id: command.id,
    kind: command.kind,
    ...(command.toolUseId !== undefined && { toolUseId: command.toolUseId }),
    ...(command.answers !== undefined && { answers: { ...command.answers } }),
    ...(command.annotations !== undefined && { annotations: annotationsJsonOf(command.annotations) }),
    ...(command.deny === true && { deny: true }),
    ...(command.message !== undefined && { message: command.message }),
  };
}

export type { PipeControlQuestionAnnotation } from "./pipe-control-fields.ts";
export type {
  PipeAnswerQuestionCommand,
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
  PipeControlOutcomeErrorKind,
  PipeDesktopSetModelCommand,
  PipeLocalSetModelCommand,
};
export {
  PIPE_CONTROL_CAPABILITIES,
  parseCapabilities,
  parsePipeControlOutcome,
  pipeControlCommandJson,
  pipeControlOutcomeJson,
  readPipeControlCommand,
};
