import type { ScopedAssessedActivity, ScopedEventActivity, ScopedEventIo } from "./event-kinds.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ScopedEventFields } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * The optional metadata a group-scoped or daemon-wide event carries (`subscribe-events`), read off a frame: the seat's
 * group, pid and kind of io, the activity its daemon reports, the stream's sequence number, and, for a subscriber that
 * asked, the state the daemon assessed. A field absent is omitted so protocol-1 shapes stay exact; a field present with
 * a wrong type or value is a malformed frame, never a silently dropped one. Unknown keys a newer daemon adds are
 * ignored.
 */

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

function isScopedAssessed(value: JsonValue): ScopedAssessedActivity | undefined {
  if (value === "unknown") {
    return value;
  }
  return isScopedActivity(value);
}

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
  const assessed = optionalField(
    frame,
    "assessedActivity",
    isScopedAssessed,
    "scoped assessedActivity is not working, idle, waiting, dead or unknown",
  );
  if (!assessed.ok) {
    return assessed;
  }
  let fields: ScopedEventFields = {};
  fields = withField(fields, "group", group.value);
  fields = withField(fields, "pid", pid.value);
  fields = withField(fields, "io", io.value);
  fields = withField(fields, "activity", activity.value);
  fields = withField(fields, "seq", seq.value);
  fields = withField(fields, "assessedActivity", assessed.value);
  return ok(fields);
}

export { codeValue, optionalField, readScopedFields };
