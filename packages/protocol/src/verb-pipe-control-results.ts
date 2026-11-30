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
}

interface PipeControlSetModelUnsupported {
  readonly seat: string;
  readonly kind: "setModel";
  readonly status: "unsupported";
  readonly reason: string;
}

type PipeControlSetModelResult = PipeControlSetModelSwitched | PipeControlSetModelUnsupported;

type PipeControlQuestionBehavior = "allow" | "deny";

interface PipeControlAnswerQuestionAnswered {
  readonly seat: string;
  readonly kind: "answerQuestion";
  readonly status: "answered";
  readonly requestId: string;
  readonly toolUseId: string;
  readonly behavior: PipeControlQuestionBehavior;
}

interface PipeControlAnswerQuestionUnanswered {
  readonly seat: string;
  readonly kind: "answerQuestion";
  readonly status: "not-pending" | "unsupported";
  readonly reason: string;
}

type PipeControlAnswerQuestionResult =
  | PipeControlAnswerQuestionAnswered
  | PipeControlAnswerQuestionUnanswered;
type PipeControlResult = PipeControlSetModelResult | PipeControlAnswerQuestionResult;

function readSetModelResult(fields: JsonObject, seat: string): ParseResult<PipeControlSetModelResult> {
  if (fields.status === "unsupported") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind: "setModel", status: "unsupported", reason: reason.value });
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
  });
}

function readAnswerQuestionResult(
  fields: JsonObject,
  seat: string,
): ParseResult<PipeControlAnswerQuestionResult> {
  const { status, behavior } = fields;
  if (status === "not-pending" || status === "unsupported") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind: "answerQuestion", status, reason: reason.value });
  }
  if (status !== "answered") {
    return malformed("reply status must be answered, not-pending, or unsupported");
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
  if (shape.value.kind === "answerQuestion") {
    return readAnswerQuestionResult(shape.value, seat.value);
  }
  return malformed("reply kind must be setModel or answerQuestion");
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
  PipeControlSetModelResult,
  PipeControlSetModelSwitched,
  PipeControlSetModelUnsupported,
  PipeControlSetModelVia,
};
export { pipeControlResultOf, readPipeControlResult };
