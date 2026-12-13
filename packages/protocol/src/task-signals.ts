import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseWaitTimeout, WAIT_TIMEOUT_ARGUMENT } from "./waits.ts";

const TASK_SIGNALS_CAPABILITY = "task-signals-v1";

// External join keys keep the shared spellings used by both signal sources.
const TASK_KEYS = {
  episode: "episode_id",
  task: "task_id",
  parent: "parent_task_id",
  event: "event_id",
  timestamp: "timestamp_ms",
} as const;

type Role = "lead" | "worker" | "reviewer" | "verifier";
type Report =
  | { readonly kind: "intervention" | "correction" | "completion" }
  | { readonly kind: "verifier"; readonly result: "pass" | "fail" };

type TaskSignalRequest = { readonly seat: string } & (
  | {
      readonly action: "enable";
      readonly [TASK_KEYS.episode]: string;
      readonly role: Role;
      readonly [TASK_KEYS.parent]?: string;
    }
  | { readonly action: "disable" }
  | ({ readonly action: "report"; readonly [TASK_KEYS.task]: string } & Report)
  | {
      readonly action: "events";
      readonly [TASK_KEYS.task]: string;
      readonly after?: string;
      readonly [WAIT_TIMEOUT_ARGUMENT]?: number;
    }
);

// Never accept an arbitrary identifier as a label: episode IDs are random join keys, not names or tokens.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function isId(value: JsonValue | undefined): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isRole(value: JsonValue | undefined): value is Role {
  return value === "lead" || value === "worker" || value === "reviewer" || value === "verifier";
}

function only(object: JsonObject, fields: readonly string[]): boolean {
  return Object.keys(object).every((key) => fields.includes(key));
}

function isReport(object: JsonObject): object is JsonObject & Report {
  if (object.kind === "verifier") {
    return object.result === "pass" || object.result === "fail";
  }
  return (
    object.result === undefined &&
    (object.kind === "intervention" || object.kind === "correction" || object.kind === "completion")
  );
}

function isRequest(args: JsonObject): args is JsonObject & TaskSignalRequest {
  if (typeof args.seat !== "string" || args.seat.length === 0) {
    return false;
  }
  switch (args.action) {
    case "enable":
      return (
        only(args, ["action", "seat", "role", "episode_id", "parent_task_id"]) &&
        isRole(args.role) &&
        isId(args.episode_id) &&
        (args.parent_task_id === undefined || isId(args.parent_task_id))
      );
    case "disable":
      return only(args, ["action", "seat"]);
    case "report":
      return (
        only(args, ["action", "seat", "task_id", "kind", "result"]) && isId(args.task_id) && isReport(args)
      );
    case "events":
      return (
        only(args, ["action", "seat", "task_id", "after", WAIT_TIMEOUT_ARGUMENT]) &&
        isId(args.task_id) &&
        (args.after === undefined || isId(args.after)) &&
        args[WAIT_TIMEOUT_ARGUMENT] !== null
      );
    default:
      return false;
  }
}

function parseTaskSignal(args: JsonObject | undefined): ParseResult<TaskSignalRequest> {
  if (args !== undefined && isRequest(args)) {
    // Only events may carry a deadline, and it is held to the daemon's own bounds for a waiting verb.
    const timeout = parseWaitTimeout(args);
    if (!timeout.ok) {
      return timeout;
    }
    return ok(args);
  }
  return malformed("invalid task signal: use UUIDv4 ids, a task role and only the fields for this action");
}

const EVENT_FIELDS = [
  "source",
  "event_id",
  "timestamp_ms",
  "episode_id",
  "task_id",
  "role",
  "kind",
  "provenance",
  "parent_task_id",
  "result",
];

// Only a child's opening fact names its parent, and a task is never its own parent.
function isLink(event: JsonObject): boolean {
  const parent = event.parent_task_id;
  return parent === undefined || (event.kind === "seat_live" && isId(parent) && parent !== event.task_id);
}

function isEvent(value: JsonValue): boolean {
  if (
    !(isJsonObjectValue(value) && only(value, EVENT_FIELDS)) ||
    value.source !== "seatd" ||
    !isId(value.event_id) ||
    !isId(value.task_id) ||
    !isId(value.episode_id) ||
    !isRole(value.role) ||
    !(Number.isSafeInteger(value.timestamp_ms) && Number(value.timestamp_ms) >= 0) ||
    !isLink(value)
  ) {
    return false;
  }
  if (value.provenance === "reported") {
    return isReport(value);
  }
  return (
    value.provenance === "observed" &&
    value.result === undefined &&
    (value.kind === "seat_live" || value.kind === "seat_exited")
  );
}

function isEventList(events: JsonValue | undefined): boolean {
  if (!Array.isArray(events)) {
    return false;
  }
  for (const event of events) {
    if (!isEvent(event)) {
      return false;
    }
  }
  return true;
}

/** A client must not forward extra fields from the socket to a task event consumer either. */
function readTaskSignalReply(value: JsonValue): ParseResult<JsonObject> {
  if (
    isJsonObjectValue(value) &&
    (isEvent(value) ||
      (only(value, ["enabled"]) && value.enabled === false) ||
      (only(value, ["events"]) && isEventList(value.events)))
  ) {
    return ok(value);
  }
  return malformed("invalid task signal reply");
}

export type { TaskSignalRequest };
export { parseTaskSignal, readTaskSignalReply, TASK_KEYS, TASK_SIGNALS_CAPABILITY };
