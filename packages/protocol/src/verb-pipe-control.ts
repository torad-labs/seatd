import { argumentsOf, hasControlCharacter, isJsonObjectValue, requireStringField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import {
  annotationsJsonOf,
  type PipeControlQuestionAnnotation,
  parseAnnotations,
  parseAnswerMap,
} from "./pipe-control-fields.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type PipeControlResult, readPipeControlResult } from "./verb-pipe-control-results.ts";
import type { VerbShape as PipeControlVerbShape } from "./verb-set.types.ts";
import { CORE_VERB_ACCESS, type VerbSpec } from "./verb-spec.ts";

/*
 * `pipeControl`: unified control verb for live pipe seats, covering Desktop-backed or pipe-local
 * model switches (`setModel`), the thinking effort a live seat runs at (`setEffort`), and answering
 * pending `AskUserQuestion` prompts (`answerQuestion`).
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly pipeControl: PipeControlVerbShape<PipeControlArguments, PipeControlResult>;
  }
}

const CAPABILITY_PLACE = 44;
const PIPE_CONTROL_CAPABILITY = "pipe-control";
/** Its own capability: a daemon that takes `setModel` and `answerQuestion` may predate `setEffort`. */
const PIPE_CONTROL_EFFORT_CAPABILITY = "pipe-control-effort";
const PIPE_CONTROL_EFFORT_PLACE = 59;
const MAX_MODEL_LENGTH = 256;
const MAX_EFFORT_LENGTH = 64;

interface PipeControlSetModelAction {
  readonly kind: "setModel";
  readonly model: string;
}

/**
 * The thinking effort a live seat runs at, in the program's own words (`low`, `medium`, `high`, `max`, whatever a
 * program offers): seatd carries the level and never holds a list of them, so a new level needs no seatd release.
 */
interface PipeControlSetEffortAction {
  readonly kind: "setEffort";
  readonly effort: string;
}

interface PipeControlAnswerQuestionAction {
  readonly kind: "answerQuestion";
  readonly toolUseId?: string | undefined;
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly annotations?: Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined;
  readonly deny?: true | undefined;
  readonly message?: string | undefined;
}

type PipeControlAction =
  | PipeControlSetModelAction
  | PipeControlSetEffortAction
  | PipeControlAnswerQuestionAction;

interface PipeControlArguments {
  readonly seat: string;
  readonly action: PipeControlAction;
  /** Opt in only if this caller can decode `status: "uncertain"`. */
  readonly shouldReportUncertain?: true | undefined;
}

/** The model or effort an action asks for, trimmed. */
function parseSetting(
  action: JsonObject,
  setting: { readonly kind: string; readonly key: "model" | "effort"; readonly maxLength: number },
): ParseResult<string> {
  const { kind, key, maxLength } = setting;
  const given = action[key];
  if (typeof given !== "string") {
    return malformed(`pipeControl ${kind} requires ${key}`);
  }
  if (hasControlCharacter(given)) {
    return malformed(`pipeControl ${key} must not contain control characters`);
  }
  const text = given.trim();
  if (text.length === 0 || text.length > maxLength) {
    return malformed(`pipeControl ${key} must be 1 to ${maxLength} characters`);
  }
  return ok(text);
}

function parseAnswerMeta(
  action: JsonObject,
): ParseResult<{ readonly toolUseId?: string; readonly deny?: true; readonly message?: string }> {
  const { toolUseId, deny, message } = action;
  if (toolUseId !== undefined && (typeof toolUseId !== "string" || toolUseId.trim().length === 0)) {
    return malformed("pipeControl answerQuestion toolUseId must be a non-empty string");
  }
  if (deny !== undefined && deny !== true) {
    return malformed("pipeControl answerQuestion deny must be true when present");
  }
  if (message !== undefined && typeof message !== "string") {
    return malformed("pipeControl answerQuestion message must be a string");
  }
  return ok({
    ...(toolUseId !== undefined && { toolUseId: toolUseId.trim() }),
    ...(deny === true && { deny: true }),
    ...(message !== undefined && { message }),
  });
}

function parseAnswerQuestionAction(action: JsonObject): ParseResult<PipeControlAnswerQuestionAction> {
  const meta = parseAnswerMeta(action);
  if (!meta.ok) {
    return meta;
  }
  const answers = parseAnswerMap(action.answers, "pipeControl answerQuestion answers");
  if (!answers.ok) {
    return answers;
  }
  const annotations = parseAnnotations(action.annotations, "pipeControl answerQuestion annotations");
  if (!annotations.ok) {
    return annotations;
  }
  const hasAnswers = answers.value !== undefined && Object.keys(answers.value).length > 0;
  if (meta.value.deny === true && (answers.value !== undefined || annotations.value !== undefined)) {
    return malformed("pipeControl answerQuestion cannot combine deny with answers or annotations");
  }
  if (meta.value.deny !== true && meta.value.message !== undefined) {
    return malformed("pipeControl answerQuestion message is a denial's reason and needs deny: true");
  }
  if (meta.value.deny !== true && !hasAnswers) {
    return malformed("pipeControl answerQuestion requires deny: true or non-empty answers");
  }
  return ok({
    kind: "answerQuestion",
    ...meta.value,
    ...(answers.value !== undefined && { answers: answers.value }),
    ...(annotations.value !== undefined && { annotations: annotations.value }),
  });
}

function parsePipeControl(args: JsonObject | undefined): ParseResult<PipeControlArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const { action } = fields;
  if (!isJsonObjectValue(action)) {
    return malformed("pipeControl requires an action object");
  }
  const request = {
    seat: seat.value,
    ...(fields.acceptUncertain === true && { shouldReportUncertain: true as const }),
  };
  if (action.kind === "setModel") {
    const model = parseSetting(action, { kind: action.kind, key: "model", maxLength: MAX_MODEL_LENGTH });
    if (!model.ok) {
      return model;
    }
    return ok({ ...request, action: { kind: "setModel", model: model.value } });
  }
  if (action.kind === "setEffort") {
    const effort = parseSetting(action, { kind: action.kind, key: "effort", maxLength: MAX_EFFORT_LENGTH });
    if (!effort.ok) {
      return effort;
    }
    return ok({ ...request, action: { kind: "setEffort", effort: effort.value } });
  }
  if (action.kind === "answerQuestion") {
    const parsed = parseAnswerQuestionAction(action);
    if (!parsed.ok) {
      return parsed;
    }
    return ok({ ...request, action: parsed.value });
  }
  return malformed("pipeControl action.kind must be setModel, setEffort or answerQuestion");
}

function pipeControlArgumentsOf(args: PipeControlArguments): JsonObject {
  const { action } = args;
  const request = {
    seat: args.seat,
    ...(args.shouldReportUncertain === true && { acceptUncertain: true }),
  };
  if (action.kind === "setModel") {
    return { ...request, action: { kind: "setModel", model: action.model } };
  }
  if (action.kind === "setEffort") {
    return { ...request, action: { kind: "setEffort", effort: action.effort } };
  }
  return {
    ...request,
    action: {
      kind: "answerQuestion",
      ...(action.toolUseId !== undefined && { toolUseId: action.toolUseId }),
      ...(action.answers !== undefined && { answers: { ...action.answers } }),
      ...(action.annotations !== undefined && { annotations: annotationsJsonOf(action.annotations) }),
      ...(action.deny === true && { deny: true }),
      ...(action.message !== undefined && { message: action.message }),
    },
  };
}

const PIPE_CONTROL_VERB: VerbSpec<PipeControlArguments, PipeControlResult> = {
  access: CORE_VERB_ACCESS.exclusiveChild,
  waits: false,
  targetArgument: "seat",
  capability: PIPE_CONTROL_CAPABILITY,
  addedCapabilities: [
    { capability: PIPE_CONTROL_CAPABILITY, place: CAPABILITY_PLACE },
    { capability: PIPE_CONTROL_EFFORT_CAPABILITY, place: PIPE_CONTROL_EFFORT_PLACE },
  ],
  parseArguments: parsePipeControl,
  readResult: readPipeControlResult,
};

export type { PipeControlQuestionAnnotation } from "./pipe-control-fields.ts";
export type {
  PipeControlAnswerQuestionResult,
  PipeControlAnswerQuestionUnanswered,
  PipeControlResult,
  PipeControlSetEffortResult,
  PipeControlSetEffortSet,
  PipeControlSetEffortUnset,
  PipeControlSetModelResult,
  PipeControlSetModelSwitched,
  PipeControlSetModelUnswitched,
} from "./verb-pipe-control-results.ts";
export type {
  PipeControlAction,
  PipeControlAnswerQuestionAction,
  PipeControlArguments,
  PipeControlSetEffortAction,
  PipeControlSetModelAction,
};
export {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_EFFORT_CAPABILITY,
  PIPE_CONTROL_VERB,
  parsePipeControl,
  pipeControlArgumentsOf,
};
