import { type ErrorCode, isErrorCode } from "./error-codes.ts";
import {
  EVENT_FRAME_TYPE,
  type ScopedEventActivity,
  type ScopedEventIo,
  SEAT_EVENT_KIND,
} from "./event-kinds.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { InboundMessage, ResponseFrame, ScopedEventFields, SeatEventMessage } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type OrUnknown, UNKNOWN_MEMBER } from "./result-field-readers.ts";
import { readSeatEnd } from "./seat-end.ts";
import type { ViewportInput } from "./viewport-input.ts";

const MAX_VIEWPORT_ORIGIN = 100_000;

/** Optional paint metadata is ignored when malformed, like any extension unknown to this peer. */
function readViewportInput(frame: JsonObject): ViewportInput | undefined {
  const value = frame.viewportInput;
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const { col, row, mouseEncoding } = value;
  if (
    typeof col !== "number" ||
    typeof row !== "number" ||
    !Number.isSafeInteger(col) ||
    !Number.isSafeInteger(row)
  ) {
    return undefined;
  }
  if (col < 0 || row < 0 || col > MAX_VIEWPORT_ORIGIN || row > MAX_VIEWPORT_ORIGIN) {
    return undefined;
  }
  if (mouseEncoding !== "legacy" && mouseEncoding !== "utf8" && mouseEncoding !== "sgr") {
    return undefined;
  }
  return { col, row, mouseEncoding };
}

function stringOf(frame: JsonObject, key: string): string | undefined {
  const value = frame[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function numberOf(frame: JsonObject, key: string): number | undefined {
  const value = frame[key];
  if (typeof value === "number") {
    return value;
  }
  return undefined;
}

function isStringRecord(value: JsonValue | undefined): value is Readonly<Record<string, string>> {
  return isJsonObjectValue(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isStringArray(value: JsonValue | undefined): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * A detailed subscriber's exit, behind `exit-detail`: `end` a string or null, `pid` a number or
 * null, `labels` an object of strings, and `omittedLabels`, present only when labels too long for
 * the frame were left out, an array of their keys (17-evaluation-layer.md section 4). A frame that
 * names one of the first three carries all of them, so a wrong type in any is a malformed frame.
 */
function readDetailedExit(frame: JsonObject, seat: string): ParseResult<SeatEventMessage> {
  const { end, pid, labels, omittedLabels } = frame;
  if (end !== null && typeof end !== "string") {
    return malformed("detailed exit has no end");
  }
  if (pid !== null && typeof pid !== "number") {
    return malformed("detailed exit has no pid");
  }
  if (!isStringRecord(labels)) {
    return malformed("detailed exit labels are not an object of strings");
  }
  const exit = { kind: "exit", seat, end, pid, labels } as const;
  if (omittedLabels === undefined) {
    return ok(exit);
  }
  if (!isStringArray(omittedLabels)) {
    return malformed("detailed exit omittedLabels is not an array of strings");
  }
  return ok({ ...exit, omittedLabels });
}

function isScopedIo(value: JsonValue | undefined): value is ScopedEventIo {
  return value === "pty" || value === "pipe";
}

function isScopedActivity(value: JsonValue | undefined): value is ScopedEventActivity {
  return value === "working" || value === "idle" || value === "waiting" || value === "dead";
}

/** Optional metadata appended by `subscribe-events`. Absent fields are omitted so protocol-1 shapes stay exact. */
function readScopedFields(frame: JsonObject): ScopedEventFields {
  let fields: ScopedEventFields = {};
  if (frame.group === null || typeof frame.group === "string") {
    fields = { ...fields, group: frame.group };
  }
  if (frame.pid === null || (typeof frame.pid === "number" && Number.isSafeInteger(frame.pid))) {
    fields = { ...fields, pid: frame.pid };
  }
  if (isScopedIo(frame.io)) {
    fields = { ...fields, io: frame.io };
  }
  if (isScopedActivity(frame.activity)) {
    fields = { ...fields, activity: frame.activity };
  }
  if (typeof frame.seq === "number" && Number.isSafeInteger(frame.seq) && frame.seq >= 1) {
    fields = { ...fields, seq: frame.seq };
  }
  return fields;
}

/** Reads an exit event: the detailed one behind `exit-detail`, or the attach/scoped lane's, with its code and signal. */
function readExitEvent(frame: JsonObject, seat: string): ParseResult<SeatEventMessage> {
  const isScopedExit = "io" in frame || "group" in frame || "activity" in frame;
  if (!isScopedExit && ("end" in frame || "pid" in frame || "labels" in frame)) {
    return readDetailedExit(frame, seat);
  }
  const exitCode = numberOf(frame, "exitCode");
  const signal = numberOf(frame, "signal");
  const scoped = readScopedFields(frame);
  let exit: Extract<SeatEventMessage, { readonly kind: "exit" }> = { kind: "exit", seat, ...scoped };
  if (exitCode !== undefined) {
    exit = { ...exit, exitCode };
  }
  if (signal !== undefined) {
    exit = { ...exit, signal };
  }
  return ok(exit);
}

/**
 * Reads one event frame. The attach lane adds a payload and the subscribe lane does not, so each
 * payload field is read when present and left out when absent
 * (`server/SocketServer.kt:472-497`). An unrecognized kind is carried through rather than
 * refused, so a newer daemon may add one without breaking this client.
 */
function readOutputEvent(frame: JsonObject, seat: string): ParseResult<SeatEventMessage> {
  const scoped = readScopedFields(frame);
  const chunk = stringOf(frame, "data");
  if (chunk === undefined) {
    return ok({ kind: "output", seat, ...scoped });
  }
  let output: SeatEventMessage = { kind: "output", seat, chunk, ...scoped };
  const viewportInput = readViewportInput(frame);
  if (viewportInput !== undefined) {
    output = { ...output, viewportInput };
  }
  const { viewportPaint } = frame;
  if (viewportPaint === "start" || viewportPaint === "end" || viewportPaint === "complete") {
    output = { ...output, viewportPaint };
  }
  return ok(output);
}

export function readEventFrame(frame: JsonObject): ParseResult<SeatEventMessage> {
  const seat = stringOf(frame, "seat");
  if (seat === undefined) {
    return malformed("event frame has no seat");
  }
  const eventName = stringOf(frame, "event");
  if (eventName === undefined) {
    return malformed("event frame has no event kind");
  }

  if (eventName === SEAT_EVENT_KIND.output) {
    return readOutputEvent(frame, seat);
  }
  if (eventName === SEAT_EVENT_KIND.exit) {
    return readExitEvent(frame, seat);
  }
  if (eventName === SEAT_EVENT_KIND.screenHashChange) {
    return ok({ kind: "screen-hash-change", seat });
  }
  if (eventName === SEAT_EVENT_KIND.diverged) {
    return ok({ kind: "diverged", seat, ...readScopedFields(frame) });
  }
  if (eventName === SEAT_EVENT_KIND.spawned) {
    return ok({ kind: "spawned", seat, ...readScopedFields(frame) });
  }
  if (eventName === SEAT_EVENT_KIND.activity) {
    return ok({ kind: "activity", seat, ...readScopedFields(frame) });
  }
  return ok({ kind: "unrecognized", eventName, seat });
}

/**
 * Reads one reply. `result` may be any JSON value, and is left unchecked here. A refusal's code that is not
 * one of the five reads as `"unknown"` with its reason untouched, since a newer daemon may add one; a refusal
 * with no code, or one that is not a string, is a frame this build cannot read.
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
    const reason = stringOf(frame, "reason") ?? "";
    const ended = readSeatEnd(frame);
    let code: OrUnknown<ErrorCode> = UNKNOWN_MEMBER;
    if (isErrorCode(wireError)) {
      code = wireError;
    }
    if (ended === undefined) {
      return ok({ ok: false, error: code, reason });
    }
    return ok({ ok: false, error: code, reason, ended });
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
