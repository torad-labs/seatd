import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireBoolean, requireString, stringOrUndefined } from "./result-field-readers.ts";

/* Reply shapes and codecs for the `pipeControl` verb (`verb-pipe-control.ts`). */

type PipeControlSetModelVia = "desktop" | "pipe";

interface PipeControlSetModelSwitched {
  readonly seat: string;
  readonly kind: "setModel";
  readonly model: string;
  readonly via: PipeControlSetModelVia;
  readonly isPersistedInDesktop: boolean;
  readonly note?: string | undefined;
  /** A Desktop call that went unanswered may still land and switch Desktop too; on the wire, `mayStillLand`. */
  readonly canStillLand?: true | undefined;
}

/**
 * A switch that did not happen: `unsupported`, nothing here can make it; `uncertain`, it failed but may still take
 * effect, so a caller says it was sent and not confirmed, and does not retry blindly. A program reads `status`, never
 * `reason`, which is wording for people.
 */
interface PipeControlSetModelUnswitched {
  readonly seat: string;
  readonly kind: "setModel";
  readonly status: "unsupported" | "uncertain";
  readonly reason: string;
}

type PipeControlSetModelResult = PipeControlSetModelSwitched | PipeControlSetModelUnswitched;

interface PipeControlSetEffortSet {
  readonly seat: string;
  readonly kind: "setEffort";
  readonly effort: string;
  readonly via: PipeControlSetModelVia;
  readonly isPersistedInDesktop: boolean;
  readonly note?: string | undefined;
  /** Sent and unanswered: the level may still take effect, so a caller does not retry blindly. */
  readonly canStillLand?: true | undefined;
}

/** An effort not set: `unsupported`, nothing here can set it; `uncertain`, it may still take effect. */
interface PipeControlSetEffortUnset {
  readonly seat: string;
  readonly kind: "setEffort";
  readonly status: "unsupported" | "uncertain";
  readonly reason: string;
}

type PipeControlSetEffortResult = PipeControlSetEffortSet | PipeControlSetEffortUnset;

type PipeControlQuestionBehavior = "allow" | "deny";

interface PipeControlAnswerQuestionAnswered {
  readonly seat: string;
  readonly kind: "answerQuestion";
  readonly status: "answered";
  readonly requestId: string;
  readonly toolUseId: string;
  readonly behavior: PipeControlQuestionBehavior;
}

/** An answer not given: `uncertain` means it was being written when it failed, so it may still land. */
interface PipeControlAnswerQuestionUnanswered {
  readonly seat: string;
  readonly kind: "answerQuestion";
  readonly status: "not-pending" | "unsupported" | "uncertain";
  readonly reason: string;
}

type PipeControlAnswerQuestionResult =
  | PipeControlAnswerQuestionAnswered
  | PipeControlAnswerQuestionUnanswered;
type PipeControlResult =
  | PipeControlSetModelResult
  | PipeControlSetEffortResult
  | PipeControlAnswerQuestionResult;

function readSetModelResult(fields: JsonObject, seat: string): ParseResult<PipeControlSetModelResult> {
  const { status } = fields;
  if (status === "unsupported" || status === "uncertain") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind: "setModel", status, reason: reason.value });
  }
  const model = requireString(fields, "model");
  const isPersistedInDesktop = requireBoolean(fields, "persistedInDesktop");
  if (!model.ok) {
    return model;
  }
  if (fields.via !== "desktop" && fields.via !== "pipe") {
    return malformed("reply via must be desktop or pipe");
  }
  if (!isPersistedInDesktop.ok) {
    return isPersistedInDesktop;
  }
  const note = stringOrUndefined(fields, "note");
  return ok({
    seat,
    kind: "setModel",
    model: model.value,
    via: fields.via,
    isPersistedInDesktop: isPersistedInDesktop.value,
    ...(note !== undefined && { note }),
    ...(fields.mayStillLand === true && { canStillLand: true }),
  });
}

function readSetEffortResult(fields: JsonObject, seat: string): ParseResult<PipeControlSetEffortResult> {
  const { status } = fields;
  if (status === "unsupported" || status === "uncertain") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind: "setEffort", status, reason: reason.value });
  }
  const effort = requireString(fields, "effort");
  const isPersistedInDesktop = requireBoolean(fields, "persistedInDesktop");
  if (!effort.ok) {
    return effort;
  }
  if (fields.via !== "desktop" && fields.via !== "pipe") {
    return malformed("reply via must be desktop or pipe");
  }
  if (!isPersistedInDesktop.ok) {
    return isPersistedInDesktop;
  }
  const note = stringOrUndefined(fields, "note");
  return ok({
    seat,
    kind: "setEffort",
    effort: effort.value,
    via: fields.via,
    isPersistedInDesktop: isPersistedInDesktop.value,
    ...(note !== undefined && { note }),
    ...(fields.mayStillLand === true && { canStillLand: true }),
  });
}

function readAnswerQuestionResult(
  fields: JsonObject,
  seat: string,
): ParseResult<PipeControlAnswerQuestionResult> {
  const { status, behavior } = fields;
  if (status === "not-pending" || status === "unsupported" || status === "uncertain") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind: "answerQuestion", status, reason: reason.value });
  }
  if (status !== "answered") {
    return malformed("reply status must be answered, not-pending, unsupported, or uncertain");
  }
  const requestId = requireString(fields, "requestId");
  const toolUseId = requireString(fields, "toolUseId");
  if (!requestId.ok) {
    return requestId;
  }
  if (!toolUseId.ok) {
    return toolUseId;
  }
  if (behavior !== "allow" && behavior !== "deny") {
    return malformed("reply behavior must be allow or deny");
  }
  return ok({
    seat,
    kind: "answerQuestion",
    status: "answered",
    requestId: requestId.value,
    toolUseId: toolUseId.value,
    behavior,
  });
}

function readPipeControlResult(result: JsonValue): ParseResult<PipeControlResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  if (shape.value.kind === "setModel") {
    return readSetModelResult(shape.value, seat.value);
  }
  if (shape.value.kind === "setEffort") {
    return readSetEffortResult(shape.value, seat.value);
  }
  if (shape.value.kind === "answerQuestion") {
    return readAnswerQuestionResult(shape.value, seat.value);
  }
  return malformed("reply kind must be setModel, setEffort or answerQuestion");
}

function pipeControlResultOf(result: PipeControlResult): JsonObject {
  if (result.kind === "setModel") {
    if ("status" in result) {
      return { seat: result.seat, kind: result.kind, status: result.status, reason: result.reason };
    }
    return {
      seat: result.seat,
      kind: result.kind,
      model: result.model,
      via: result.via,
      persistedInDesktop: result.isPersistedInDesktop,
      ...(result.note !== undefined && { note: result.note }),
      ...(result.canStillLand === true && { mayStillLand: true }),
    };
  }
  if (result.kind === "setEffort") {
    if ("status" in result) {
      return { seat: result.seat, kind: result.kind, status: result.status, reason: result.reason };
    }
    return {
      seat: result.seat,
      kind: result.kind,
      effort: result.effort,
      via: result.via,
      persistedInDesktop: result.isPersistedInDesktop,
      ...(result.note !== undefined && { note: result.note }),
      ...(result.canStillLand === true && { mayStillLand: true }),
    };
  }
  if (result.status !== "answered") {
    return { seat: result.seat, kind: result.kind, status: result.status, reason: result.reason };
  }
  return {
    seat: result.seat,
    kind: result.kind,
    status: result.status,
    requestId: result.requestId,
    toolUseId: result.toolUseId,
    behavior: result.behavior,
  };
}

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
};
export { pipeControlResultOf, readPipeControlResult };
