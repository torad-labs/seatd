import { argumentsOf, isJsonObjectValue, requireStringField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import {
  annotationsJsonOf,
  type PipeControlQuestionAnnotation,
  parseAnnotations,
  parseAnswerMap,
} from "./pipe-control-fields.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type PipeControlResult, readPipeControlResult } from "./verb-pipe-control-results.ts";
import { PIPE_INPUT_VERB, type PipeInputArguments, type PipeInputResult } from "./verb-pipe-input.ts";
import type { VerbShape as PipeControlVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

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
const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_DEL = 0x7f;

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

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < ASCII_PRINTABLE_MIN || code === ASCII_DEL) {
      return true;
    }
  }
  return false;
}

function parseSetModelAction(action: JsonObject): ParseResult<PipeControlSetModelAction> {
  if (typeof action.model !== "string") {
    return malformed("pipeControl setModel requires model");
  }
  if (hasControlCharacter(action.model)) {
    return malformed("pipeControl model must not contain control characters");
  }
  const model = action.model.trim();
  if (model.length === 0 || model.length > MAX_MODEL_LENGTH) {
    return malformed(`pipeControl model must be 1 to ${MAX_MODEL_LENGTH} characters`);
  }
  return ok({ kind: "setModel", model });
}

function parseSetEffortAction(action: JsonObject): ParseResult<PipeControlSetEffortAction> {
  if (typeof action.effort !== "string") {
    return malformed("pipeControl setEffort requires effort");
  }
  if (hasControlCharacter(action.effort)) {
    return malformed("pipeControl effort must not contain control characters");
  }
  const effort = action.effort.trim();
  if (effort.length === 0 || effort.length > MAX_EFFORT_LENGTH) {
    return malformed(`pipeControl effort must be 1 to ${MAX_EFFORT_LENGTH} characters`);
  }
  return ok({ kind: "setEffort", effort });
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
    const parsed = parseSetModelAction(action);
    if (!parsed.ok) {
      return parsed;
    }
    return ok({ ...request, action: parsed.value });
  }
  if (action.kind === "setEffort") {
    const parsed = parseSetEffortAction(action);
    if (!parsed.ok) {
      return parsed;
    }
    return ok({ ...request, action: parsed.value });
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
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: PIPE_CONTROL_CAPABILITY,
  addedCapabilities: [
    { capability: PIPE_CONTROL_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    {
      capability: PIPE_CONTROL_EFFORT_CAPABILITY,
      place: PIPE_CONTROL_EFFORT_PLACE,
      optIn: undefined,
    },
  ],
  parseArguments: parsePipeControl,
  readResult: readPipeControlResult,
};

const PIPE_RUNTIME_VERBS: {
  readonly pipeInput: VerbSpec<PipeInputArguments, PipeInputResult>;
  readonly pipeControl: VerbSpec<PipeControlArguments, PipeControlResult>;
} = { pipeInput: PIPE_INPUT_VERB, pipeControl: PIPE_CONTROL_VERB };

export type { PipeControlQuestionAnnotation } from "./pipe-control-fields.ts";
export type {
  PipeControlAnswerQuestionAnswered,
  PipeControlAnswerQuestionResult,
  PipeControlAnswerQuestionUnanswered,
  PipeControlQuestionBehavior,
  PipeControlResult,
  PipeControlSetEffortResult,
  PipeControlSetEffortSet,
  PipeControlSetEffortUnset,
  PipeControlSetModelResult,
  PipeControlSetModelSwitched,
  PipeControlSetModelUnswitched,
  PipeControlSetModelVia,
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
  PIPE_CONTROL_EFFORT_PLACE,
  PIPE_CONTROL_VERB,
  PIPE_RUNTIME_VERBS,
  parsePipeControl,
  pipeControlArgumentsOf,
};
