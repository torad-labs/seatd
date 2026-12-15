import { isJsonObjectValue } from "./field-readers.ts";
import { count, isCommit, isDigest, only } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseWaitTimeout, WAIT_TIMEOUT_ARGUMENT } from "./waits.ts";

const TASK_SIGNALS_CAPABILITY = "task-signals-v1";

// External join keys keep the shared spellings used by both signal sources.
const TASK_KEYS = {
  episode: "episode_id",
  task: "task_id",
  parent: "parent_task_id",
  extended: "extended",
  event: "event_id",
  timestamp: "timestamp_ms",
  checkExitCode: "check_exit_code",
  checkCommit: "check_commit",
  checkDigest: "check_digest",
  waitKind: "wait_kind",
  idleMs: "idle_ms",
  budgetTokens: "budget_tokens",
  exitCode: "exit_code",
  exitSignal: "exit_signal",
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
      readonly [TASK_KEYS.extended]?: true;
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

const EXIT_SIGNAL = /^[A-Z][A-Z0-9_]{0,15}$/u;

function isExitSignal(value: JsonValue | undefined): value is string {
  return typeof value === "string" && EXIT_SIGNAL.test(value);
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
        only(args, ["action", "seat", "role", "episode_id", "parent_task_id", "extended"]) &&
        (args.extended === undefined || args.extended === true) &&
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
];

function isObserved(event: JsonObject): boolean {
  switch (event.kind) {
    case "seat_live":
      return (
        only(event, [...EVENT_FIELDS, "parent_task_id"]) &&
        (event.parent_task_id === undefined ||
          (isId(event.parent_task_id) && event.parent_task_id !== event.task_id))
      );
    case "seat_exited":
      return only(event, EVENT_FIELDS);
    case "retry":
      return only(event, [...EVENT_FIELDS, "attempt"]) && count(event.attempt) && event.attempt > 0;
    case "permission_wait":
      return (
        only(event, [...EVENT_FIELDS, "wait_kind"]) &&
        (event.wait_kind === "waiting" || event.wait_kind === "approval" || event.wait_kind === "question")
      );
    case "stall_detected":
      return only(event, [...EVENT_FIELDS, "idle_ms"]) && count(event.idle_ms);
    case "budget_exceeded":
      return (
        only(event, [...EVENT_FIELDS, "tokens", "budget_tokens"]) &&
        count(event.tokens) &&
        count(event.budget_tokens) &&
        event.budget_tokens > 0
      );
    case "exit_status":
      return (
        only(event, [...EVENT_FIELDS, "termination", "exit_code", "exit_signal"]) &&
        (event.termination === "nonzero" ||
          event.termination === "signaled" ||
          event.termination === "fault") &&
        (event.exit_code === undefined || count(event.exit_code)) &&
        (event.exit_signal === undefined || isExitSignal(event.exit_signal))
      );
    default:
      return false;
  }
}

function isEvent(value: JsonValue): boolean {
  if (
    !isJsonObjectValue(value) ||
    value.source !== "seatd" ||
    !isId(value.event_id) ||
    !isId(value.task_id) ||
    !isId(value.episode_id) ||
    !isRole(value.role) ||
    !count(value.timestamp_ms)
  ) {
    return false;
  }
  if (value.provenance === "observed") {
    return isObserved(value);
  }
  if (value.provenance !== "reported" || !isReport(value)) {
    return false;
  }
  if (value.kind !== "verifier") {
    return only(value, EVENT_FIELDS);
  }
  return (
    only(value, [...EVENT_FIELDS, "result", "check_exit_code", "check_commit", "check_digest"]) &&
    (value.check_exit_code === undefined || count(value.check_exit_code)) &&
    (value.check_commit === undefined || isCommit(value.check_commit)) &&
    (value.check_digest === undefined || isDigest(value.check_digest))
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
export { isExitSignal, parseTaskSignal, readTaskSignalReply, TASK_KEYS, TASK_SIGNALS_CAPABILITY };
