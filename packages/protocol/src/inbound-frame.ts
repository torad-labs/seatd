/*
 * Reads one wire frame off the stream: a reply answers the oldest request still waiting, since requests carry no
 * id (`attach/SeatdSocketClient.kt`), and an event is read strictly by its lane, with a field present with a
 * wrong type refused as malformed rather than silently dropped.
 */
import { type ErrorCode, isErrorCode } from "./error-codes.ts";
import { EVENT_FRAME_TYPE } from "./event-kinds.ts";
import { isJsonObjectValue, optionalStringField } from "./field-readers.ts";
import { readEventFrame } from "./inbound-event-frame.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { InboundMessage, ResponseFrame } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type OrUnknown, UNKNOWN_MEMBER } from "./result-field-readers.ts";
import { readSeatEnd } from "./seat-end.ts";
import { readRealmRefusal } from "./verb-spec.ts";

/**
 * Reads one reply. `result` may be any JSON value, and is left unchecked here. A refusal's code that this build
 * does not know reads as `"unknown"` with its reason untouched, since a newer daemon may add one; a refusal with
 * no code, or one that is not a string, is a frame this build cannot read.
 */
export function readResponseFrame(frame: JsonObject): ParseResult<ResponseFrame> {
  const isOk = frame.ok;
  if (isOk === true) {
    const { result } = frame;
    return ok({ ok: true, result: result ?? null });
  }
  if (isOk === false) {
    const wireError = frame.error;
    if (typeof wireError !== "string") {
      return malformed("error frame carries no error code");
    }
    const reason = optionalStringField(frame, "reason") ?? "";
    const ended = readSeatEnd(frame);
    const realmRefusal = readRealmRefusal(frame);
    let code: OrUnknown<ErrorCode> = UNKNOWN_MEMBER;
    if (isErrorCode(wireError)) {
      code = wireError;
    }
    return ok({
      ok: false,
      error: code,
      reason,
      ...(ended !== undefined && { ended }),
      ...(realmRefusal !== undefined && { realmRefusal }),
    });
  }
  return malformed("frame is neither a reply nor an event");
}

/**
 * Sorts one decoded frame into a reply or an event. A frame whose `type` is `event` is an event;
 * everything else answers the oldest request still waiting, because requests carry no id
 * (`attach/SeatdSocketClient.kt`).
 */
export function readInboundFrame(payload: JsonValue): ParseResult<InboundMessage> {
  if (!isJsonObjectValue(payload)) {
    return malformed("frame is not an object");
  }
  if (payload.type === EVENT_FRAME_TYPE) {
    const event = readEventFrame(payload);
    if (!event.ok) {
      return event;
    }
    return ok({ kind: "event", event: event.value });
  }
  const response = readResponseFrame(payload);
  if (!response.ok) {
    return response;
  }
  return ok({ kind: "response", response: response.value });
}
