import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import {
  annotationsJsonOf,
  parseAnnotations,
  parseAnswerMap,
  parsePermissionAnswer,
  permissionAnswerJson,
} from "./pipe-control-fields.ts";
import type {
  PipeAnswerPermissionCommand,
  PipeAnswerQuestionCommand,
  PipeControlCommand,
  PipeDesktopSetEffortCommand,
  PipeDesktopSetModelCommand,
  PipeLocalSetEffortCommand,
  PipeLocalSetModelCommand,
  PipeStopTaskCommand,
} from "./pipe-control-wire.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { requireString, stringOrUndefined } from "./result-field-readers.ts";

/* Reading and writing the control commands the daemon hands a launcher over `pipeInput` (`pipe-control-wire.ts`). */

function readDesktopSetModel(fields: JsonObject, id: string): ParseResult<PipeDesktopSetModelCommand> {
  const hostSession = requireString(fields, "hostSession");
  const model = requireString(fields, "model");
  if (!hostSession.ok) {
    return hostSession;
  }
  if (!model.ok) {
    return model;
  }
  return ok({ id, kind: "desktopSetModel", hostSession: hostSession.value, model: model.value });
}

function readDesktopSetEffort(fields: JsonObject, id: string): ParseResult<PipeDesktopSetEffortCommand> {
  const hostSession = requireString(fields, "hostSession");
  const effort = requireString(fields, "effort");
  if (!hostSession.ok) {
    return hostSession;
  }
  if (!effort.ok) {
    return effort;
  }
  return ok({ id, kind: "desktopSetEffort", hostSession: hostSession.value, effort: effort.value });
}

function readLocalSetModel(fields: JsonObject, id: string): ParseResult<PipeLocalSetModelCommand> {
  const model = requireString(fields, "model");
  if (!model.ok) {
    return model;
  }
  return ok({ id, kind: "pipeSetModel", model: model.value });
}

function readLocalSetEffort(fields: JsonObject, id: string): ParseResult<PipeLocalSetEffortCommand> {
  const effort = requireString(fields, "effort");
  if (!effort.ok) {
    return effort;
  }
  return ok({ id, kind: "pipeSetEffort", effort: effort.value });
}

function readStopTask(fields: JsonObject, id: string): ParseResult<PipeStopTaskCommand> {
  const task = requireString(fields, "task");
  if (!task.ok) {
    return task;
  }
  return ok({ id, kind: "stopTask", task: task.value });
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

function readAnswerPermission(fields: JsonObject, id: string): ParseResult<PipeAnswerPermissionCommand> {
  const answer = parsePermissionAnswer(fields, "pipeInput control");
  if (!answer.ok) {
    return answer;
  }
  return ok({ id, kind: "answerPermission", ...answer.value });
}

type CommandReader = (fields: JsonObject, id: string) => ParseResult<PipeControlCommand>;

const COMMAND_READERS = new Map<string, CommandReader>([
  ["answerPermission", readAnswerPermission],
  ["answerQuestion", readAnswerCommand],
  ["desktopSetEffort", readDesktopSetEffort],
  ["desktopSetModel", readDesktopSetModel],
  ["pipeSetEffort", readLocalSetEffort],
  ["pipeSetModel", readLocalSetModel],
  ["stopTask", readStopTask],
]);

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
  const read = COMMAND_READERS.get(kind.value);
  if (read === undefined) {
    return malformed(`unknown pipeInput control kind: ${kind.value}`);
  }
  return read(value, id.value);
}

function pipeControlCommandJson(command: PipeControlCommand): JsonObject {
  if (command.kind === "desktopSetModel") {
    return { id: command.id, kind: command.kind, hostSession: command.hostSession, model: command.model };
  }
  if (command.kind === "desktopSetEffort") {
    return {
      id: command.id,
      kind: command.kind,
      hostSession: command.hostSession,
      effort: command.effort,
    };
  }
  if (command.kind === "pipeSetModel") {
    return { id: command.id, kind: command.kind, model: command.model };
  }
  if (command.kind === "pipeSetEffort") {
    return { id: command.id, kind: command.kind, effort: command.effort };
  }
  if (command.kind === "stopTask") {
    return { id: command.id, kind: command.kind, task: command.task };
  }
  if (command.kind === "answerPermission") {
    return { id: command.id, kind: command.kind, ...permissionAnswerJson(command) };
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

export { pipeControlCommandJson, readPipeControlCommand };
