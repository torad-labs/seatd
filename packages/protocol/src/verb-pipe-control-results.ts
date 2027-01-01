import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireBoolean, requireString, stringOrUndefined } from "./result-field-readers.ts";

/* Reply shapes and codecs for the `pipeControl` verb (`verb-pipe-control.ts`). */

type PipeControlSetModelVia = "desktop" | "pipe";

/** A model or effort switch that was made. */
interface PipeControlSwitched {
  readonly seat: string;
  readonly via: PipeControlSetModelVia;
  readonly isPersistedInDesktop: boolean;
  readonly note?: string | undefined;
  /**
   * On the wire, `mayStillLand`. For a model: a Desktop call that went unanswered may still land and switch Desktop
   * too. For an effort: it was sent and unanswered, so the level may still take effect and a caller does not retry
   * blindly.
   */
  readonly canStillLand?: true | undefined;
}

/**
 * A switch that did not happen: `unsupported`, nothing here can make it; `uncertain`, it failed but may still take
 * effect, so a caller says it was sent and not confirmed, and does not retry blindly. A program reads `status`, never
 * `reason`, which is wording for people.
 */
interface PipeControlUnswitched {
  readonly seat: string;
  readonly status: "unsupported" | "uncertain";
  readonly reason: string;
}

interface PipeControlSetModelSwitched extends PipeControlSwitched {
  readonly kind: "setModel";
  readonly model: string;
}

interface PipeControlSetModelUnswitched extends PipeControlUnswitched {
  readonly kind: "setModel";
}

type PipeControlSetModelResult = PipeControlSetModelSwitched | PipeControlSetModelUnswitched;

interface PipeControlSetEffortSet extends PipeControlSwitched {
  readonly kind: "setEffort";
  readonly effort: string;
}

interface PipeControlSetEffortUnset extends PipeControlUnswitched {
  readonly kind: "setEffort";
}

type PipeControlSetEffortResult = PipeControlSetEffortSet | PipeControlSetEffortUnset;

type PipeControlQuestionBehavior = "allow" | "deny";

/** What was answered: a question, or a request to use a tool. Both are answered, or not, in the same words. */
type PipeControlAnswerKind = "answerQuestion" | "answerPermission";

interface PipeControlAnswerQuestionAnswered {
  readonly seat: string;
  readonly kind: PipeControlAnswerKind;
  readonly status: "answered";
  readonly requestId: string;
  readonly toolUseId: string;
  readonly behavior: PipeControlQuestionBehavior;
}

/** An answer not given: `uncertain` means it was being written when it failed, so it may still land. */
interface PipeControlAnswerQuestionUnanswered {
  readonly seat: string;
  readonly kind: PipeControlAnswerKind;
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

/** A switch's reply, whose new setting the wire names by `key`. */
function readSwitchReply(
  fields: JsonObject,
  seat: string,
  key: "model" | "effort",
): ParseResult<PipeControlUnswitched | (PipeControlSwitched & { readonly setting: string })> {
  const { status } = fields;
  if (status === "unsupported" || status === "uncertain") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, status, reason: reason.value });
  }
  const setting = requireString(fields, key);
  if (!setting.ok) {
    return setting;
  }
  if (fields.via !== "desktop" && fields.via !== "pipe") {
    return malformed("reply via must be desktop or pipe");
  }
  const isPersistedInDesktop = requireBoolean(fields, "persistedInDesktop");
  if (!isPersistedInDesktop.ok) {
    return isPersistedInDesktop;
  }
  const note = stringOrUndefined(fields, "note");
  return ok({
    seat,
    setting: setting.value,
    via: fields.via,
    isPersistedInDesktop: isPersistedInDesktop.value,
    ...(note !== undefined && { note }),
    ...(fields.mayStillLand === true && { canStillLand: true }),
  });
}

function readSetModelResult(fields: JsonObject, seat: string): ParseResult<PipeControlSetModelResult> {
  const reply = readSwitchReply(fields, seat, "model");
  if (!reply.ok) {
    return reply;
  }
  if ("status" in reply.value) {
    return ok({ kind: "setModel", ...reply.value });
  }
  const { setting, ...switched } = reply.value;
  return ok({ kind: "setModel", model: setting, ...switched });
}

function readSetEffortResult(fields: JsonObject, seat: string): ParseResult<PipeControlSetEffortResult> {
  const reply = readSwitchReply(fields, seat, "effort");
  if (!reply.ok) {
    return reply;
  }
  if ("status" in reply.value) {
    return ok({ kind: "setEffort", ...reply.value });
  }
  const { setting, ...switched } = reply.value;
  return ok({ kind: "setEffort", effort: setting, ...switched });
}

function readAnswerQuestionResult(
  fields: JsonObject,
  { seat, kind }: { readonly seat: string; readonly kind: PipeControlAnswerKind },
): ParseResult<PipeControlAnswerQuestionResult> {
  const { status, behavior } = fields;
  if (status === "not-pending" || status === "unsupported" || status === "uncertain") {
    const reason = requireString(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ seat, kind, status, reason: reason.value });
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
    kind,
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
  const { kind } = shape.value;
  if (kind === "answerQuestion" || kind === "answerPermission") {
    return readAnswerQuestionResult(shape.value, { seat: seat.value, kind });
  }
  return malformed("reply kind must be setModel, setEffort, answerQuestion or answerPermission");
}

/** The new setting as the wire names it. */
function settingJson(result: PipeControlSetModelSwitched | PipeControlSetEffortSet): JsonObject {
  if (result.kind === "setModel") {
    return { model: result.model };
  }
  return { effort: result.effort };
}

function pipeControlResultOf(result: PipeControlResult): JsonObject {
  const { seat, kind } = result;
  if ("status" in result && result.status !== "answered") {
    return { seat, kind, status: result.status, reason: result.reason };
  }
  if (result.kind === "answerQuestion" || result.kind === "answerPermission") {
    return {
      seat,
      kind,
      status: result.status,
      requestId: result.requestId,
      toolUseId: result.toolUseId,
      behavior: result.behavior,
    };
  }
  return {
    seat,
    kind,
    ...settingJson(result),
    via: result.via,
    persistedInDesktop: result.isPersistedInDesktop,
    ...(result.note !== undefined && { note: result.note }),
    ...(result.canStillLand === true && { mayStillLand: true }),
  };
}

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
};
export { pipeControlResultOf, readPipeControlResult };
