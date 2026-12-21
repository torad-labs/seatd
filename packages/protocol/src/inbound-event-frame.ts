/*
 * Reads an event frame off the stream: the attach lane adds a payload and the subscribe lane does not,
 * so each payload field is read when present and left out when absent (`server/SocketServer.kt:472-497`).
 * An unrecognized kind is carried through rather than refused, so a newer daemon may add one without
 * breaking this client. A field present with a wrong type is a malformed frame in any lane, never a
 * silently dropped field.
 */
import { type ScopedEventActivity, type ScopedEventIo, SEAT_EVENT_KIND } from "./event-kinds.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ScopedEventFields, SeatEventMessage } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { readSilenceEvent } from "./seat-silence.ts";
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

function isScopedIo(value: JsonValue): ScopedEventIo | undefined {
  if (value === "pty" || value === "pipe") {
    return value;
  }
  return undefined;
}

function isScopedActivity(value: JsonValue): ScopedEventActivity | undefined {
  if (value === "working" || value === "idle" || value === "waiting" || value === "dead") {
    return value;
  }
  return undefined;
}

/**
 * Optional metadata appended by `subscribe-events`. A field absent is omitted so protocol-1 shapes stay exact; a
 * field present with a wrong type or value is a malformed frame, never a silently dropped field. Unknown keys a
 * newer daemon adds are ignored.
 */
/** Reads one optional field: absent is fine; a wrong type or value is a malformed frame. */
function optionalField<T>(
  frame: JsonObject,
  key: string,
  read: (value: JsonValue) => T | undefined,
  reason: string,
): ParseResult<T | undefined> {
  const value = frame[key];
  if (value === undefined) {
    return ok(undefined);
  }
  const readValue = read(value);
  if (readValue === undefined) {
    return malformed(reason);
  }
  return ok(readValue);
}

function groupValue(value: JsonValue): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function codeValue(value: JsonValue): number | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  return undefined;
}

function positiveSeq(value: JsonValue): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  return undefined;
}

function withField(
  fields: ScopedEventFields,
  key: keyof ScopedEventFields,
  value: ScopedEventFields[keyof ScopedEventFields] | undefined,
): ScopedEventFields {
  if (value === undefined) {
    return fields;
  }
  return { ...fields, [key]: value };
}

function readScopedFields(frame: JsonObject): ParseResult<ScopedEventFields> {
  const group = optionalField(frame, "group", groupValue, "scoped group is not a string or null");
  if (!group.ok) {
    return group;
  }
  const pid = optionalField(frame, "pid", codeValue, "scoped pid is not a safe integer or null");
  if (!pid.ok) {
    return pid;
  }
  const io = optionalField(frame, "io", isScopedIo, "scoped io is not pty or pipe");
  if (!io.ok) {
    return io;
  }
  const activity = optionalField(
    frame,
    "activity",
    isScopedActivity,
    "scoped activity is not working, idle, waiting or dead",
  );
  if (!activity.ok) {
    return activity;
  }
  const seq = optionalField(frame, "seq", positiveSeq, "scoped seq is not a positive safe integer");
  if (!seq.ok) {
    return seq;
  }
  let fields: ScopedEventFields = {};
  fields = withField(fields, "group", group.value);
  fields = withField(fields, "pid", pid.value);
  fields = withField(fields, "io", io.value);
  fields = withField(fields, "activity", activity.value);
  fields = withField(fields, "seq", seq.value);
  return ok(fields);
}

type ExitMessage = Extract<SeatEventMessage, { readonly kind: "exit" }>;

/** Folds the optional `exitCode`/`signal` onto an exit, dropping an explicit null so protocol-1 shapes stay exact. */
function withCodes(
  exit: ExitMessage,
  codes: { readonly exitCode: number | null | undefined; readonly signal: number | null | undefined },
): ExitMessage {
  let merged = exit;
  if (codes.exitCode !== undefined && codes.exitCode !== null) {
    merged = { ...merged, exitCode: codes.exitCode };
  }
  if (codes.signal !== undefined && codes.signal !== null) {
    merged = { ...merged, signal: codes.signal };
  }
  return merged;
}

/**
 * Reads an exit event: the detailed one behind `exit-detail`, or the plain/scoped lane's, with its code and
 * signal. An exit frame carries from at most one lane; carrying both is a malformed frame. A field present
 * with a wrong type is a malformed frame in either lane, never a silently dropped field. A pid with no
 * scoped discriminator is a detailed subscriber's pid, so its frame is read by the detailed rules: a plain
 * `pid` alone is not a scoped exit.
 */
function readExitEvent(frame: JsonObject, seat: string): ParseResult<SeatEventMessage> {
  const hasScoped = "io" in frame || "group" in frame || "activity" in frame || "seq" in frame;
  const detailed =
    "end" in frame || "labels" in frame || "omittedLabels" in frame || ("pid" in frame && !hasScoped);
  if (detailed && hasScoped) {
    return malformed("an exit frame carries both detailed and scoped fields");
  }
  const exitCode = optionalField(frame, "exitCode", codeValue, "exitCode is not a safe integer or null");
  if (!exitCode.ok) {
    return exitCode;
  }
  const signal = optionalField(frame, "signal", codeValue, "signal is not a safe integer or null");
  if (!signal.ok) {
    return signal;
  }
  const codes = { exitCode: exitCode.value, signal: signal.value };
  if (detailed) {
    const detailedExit = readDetailedExit(frame, seat);
    if (!detailedExit.ok) {
      return detailedExit;
    }
    if (detailedExit.value.kind !== "exit") {
      return detailedExit;
    }
    return ok(withCodes(detailedExit.value, codes));
  }
  const scoped = readScopedFields(frame);
  if (!scoped.ok) {
    return scoped;
  }
  return ok(withCodes({ kind: "exit", seat, ...scoped.value }, codes));
}

/** Reads one event frame. */
function readOutputEvent(frame: JsonObject, seat: string): ParseResult<SeatEventMessage> {
  const chunk = stringOf(frame, "data");
  const scoped = readScopedFields(frame);
  if (!scoped.ok) {
    return scoped;
  }
  if (chunk === undefined) {
    return ok({ kind: "output", seat, ...scoped.value });
  }
  let output: SeatEventMessage = { kind: "output", seat, chunk, ...scoped.value };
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

/** Reads a scoped event kind whose frame carries no payload: diverged, spawned and activity. */
function readScopedKind(
  frame: JsonObject,
  seat: string,
  kind: "diverged" | "spawned" | "activity",
): ParseResult<SeatEventMessage> {
  const scoped = readScopedFields(frame);
  if (!scoped.ok) {
    return scoped;
  }
  return ok({ kind, seat, ...scoped.value });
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
    return readScopedKind(frame, seat, "diverged");
  }
  if (eventName === SEAT_EVENT_KIND.spawned) {
    return readScopedKind(frame, seat, "spawned");
  }
  if (eventName === SEAT_EVENT_KIND.activity) {
    return readScopedKind(frame, seat, "activity");
  }
  if (eventName === SEAT_EVENT_KIND.silent || eventName === SEAT_EVENT_KIND.resumed) {
    return readSilenceEvent(frame, { seat, kind: eventName });
  }
  return ok({ kind: "unrecognized", eventName, seat });
}

/** Reads a string field, or undefined when it is absent or not a string. */
export function stringOf(frame: JsonObject, key: string): string | undefined {
  const value = frame[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}
