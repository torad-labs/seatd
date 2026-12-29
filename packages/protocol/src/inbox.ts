import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";

/*
 * The turn inbox's line protocol (docs/harness-profiles.md): a caller writes one JSON request per line to
 * `<root>/inbox/<seat>.sock` and reads one JSON answer per line back. It is its own protocol, beside wire protocol 1
 * and touching none of it: no verb, no capability place. The daemon and every client read lines with this file.
 *
 * It states what a line means, never its bytes: a client reads answers as JSON and takes the fields it knows.
 */

import type { InboxAnswer } from "./inbox-answer.types.ts";

const LINE_ENCODER = new TextEncoder();
const DEFAULT_FROM = "inbox";
const LINE_BREAKS = /\r\n?/gu;
/** A control character (Unicode Cc) that is not a tab or a line feed. */
const FORBIDDEN_CONTROL = /[^\P{Cc}\t\n]/u;
const REQUEST_KEYS = ["message", "status", "cancel", "now", "stop", "stopTask", "pending", "hello"] as const;

type RequestKey = (typeof REQUEST_KEYS)[number];

/** A line refused before it became a request: the reasons are the two a line can fail on. */
interface LineRefusal {
  readonly kind: "refused";
  readonly id: string | undefined;
  readonly reason: "malformed" | "too-large";
  readonly detail: string;
}

function refused(id: string | undefined, reason: LineRefusal["reason"], detail: string): LineRefusal {
  return { kind: "refused", id, reason, detail };
}

function usableId(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string" && value !== "") {
    return value;
  }
  return undefined;
}

/** The requests a line names: a message by `id` or `text`, the others by their own key. */
function namedRequests(request: JsonObject): RequestKey[] {
  const named: RequestKey[] = [];
  for (const key of REQUEST_KEYS) {
    if (key === "message") {
      if ("id" in request || "text" in request) {
        named.push(key);
      }
    } else if (key in request) {
      named.push(key);
    }
  }
  return named;
}

function readMessage(request: JsonObject): InboxRequest {
  const id = usableId(request.id);
  if (id === undefined) {
    return refused(undefined, "malformed", "id must be a non-empty string");
  }
  const { text } = request;
  if (typeof text !== "string") {
    return refused(id, "malformed", "text must be a string");
  }
  const written = text.replace(LINE_BREAKS, "\n");
  if (written.trim() === "") {
    return refused(id, "malformed", "text must not be blank");
  }
  if (FORBIDDEN_CONTROL.test(written)) {
    return refused(id, "malformed", "text may hold no control character other than tab and line feed");
  }
  const { program } = request;
  if (program !== undefined && typeof program !== "boolean") {
    return refused(id, "malformed", "program must be true or false");
  }
  const from = usableId(request.from) ?? DEFAULT_FROM;
  return { kind: "message", id, text: written, from, ...(program === true && { isProgram: true }) };
}

function readIdRequest(request: JsonObject, key: "status" | "cancel" | "now"): InboxRequest {
  const id = usableId(request[key]);
  if (id === undefined) {
    return refused(undefined, "malformed", `${key} must name an id, a non-empty string`);
  }
  if (key === "now" && request.acceptsQueued === true) {
    return { kind: key, id, acceptsQueued: true };
  }
  return { kind: key, id };
}

/** The task is the program's own name for it, which seatd hands back as it came. */
function readStopTask(request: JsonObject): InboxRequest {
  const task = usableId(request.stopTask);
  if (task === undefined) {
    return refused(undefined, "malformed", "stopTask must name a task, a non-empty string");
  }
  return { kind: "stopTask", task };
}

function readSeatRequest(request: JsonObject, key: "stop" | "pending" | "hello"): InboxRequest {
  if (request[key] !== true) {
    return refused(undefined, "malformed", `${key} must be true`);
  }
  return { kind: key };
}

function readRequest(request: JsonObject): InboxRequest {
  if (request.v !== INBOX_PROTOCOL_VERSION) {
    return refused(usableId(request.id), "malformed", "v must be the number 1");
  }
  const named = namedRequests(request);
  const [only, ...others] = named;
  if (only === undefined) {
    return refused(
      undefined,
      "malformed",
      "a line must name a request: id and text, status, cancel, now, stop, stopTask, pending or hello",
    );
  }
  if (others.length > 0) {
    return refused(undefined, "malformed", `a line names one request, not ${named.join(" and ")}`);
  }
  switch (only) {
    case "message":
      return readMessage(request);
    case "status":
    case "cancel":
    case "now":
      return readIdRequest(request, only);
    case "stopTask":
      return readStopTask(request);
    case "stop":
    case "pending":
    case "hello":
      return readSeatRequest(request, only);
    default: {
      const unreachable: never = only;
      throw new Error(`unreachable inbox request ${String(unreachable)}`);
    }
  }
}

/** The protocol's version: every request carries `"v": 1`. */
const INBOX_PROTOCOL_VERSION = 1;

/**
 * The inbox contract revision; the request version stays 1. From 3 on, a message may say a program wrote it. From 4
 * on, `stopTask` stops one background task. From 5, `now` with `acceptsQueued` can report `queued` while intake is outstanding.
 */
const INBOX_REVISION = 5;

/** A request line is at most this many UTF-8 bytes, its newline aside. Past it the daemon refuses the line, naming no id, and ends the connection, so no program holds an unbounded line in it. */
const INBOX_MAX_LINE_BYTES = 65_536;

/** Why a message waits. An open set: a client shows the name it reads. A later adapter adds its own. A hold is written when it starts and again at once when its reason changes, each time with `since`; it is not repeated while it lasts. */
const INBOX_HOLD = {
  draftInBox: "draft-in-box",
  returnedInBox: "returned-in-box",
  questionOpen: "question-open",
  programStarting: "program-starting",
  boxNotShown: "box-not-shown",
  /** The seat's terminal takes no key just now, as while seatd reconnects to its holder. The message goes once it does. */
  terminalUnreachable: "terminal-unreachable",
  /** A pipe seat's message its program holds in its queue while a turn runs (docs/harness-profiles.md section 14). */
  queuedMidTurn: "queued-mid-turn",
  /** The seat's launcher takes another line first, or its session is switching or clearing. */
  launcherBusy: "launcher-busy",
  /** The seat's launcher asks for no input, as while it reconnects. The message goes once it asks again. */
  launcherNotAsking: "launcher-not-asking",
} as const;

/** Why a message, or a line, was refused. An open set. */
const INBOX_REFUSAL = {
  malformed: "malformed",
  tooLarge: "too-large",
  idConflict: "id-conflict",
  trailingBackslash: "trailing-backslash",
  storeFailed: "store-failed",
  unknownId: "unknown-id",
  entryFailed: "entry-failed",
  screenTooSmall: "screen-too-small",
  noInputBox: "no-input-box",
  seatGone: "seat-gone",
  /** The seat's run said Done and is stopping: a new message would reach no one (`seat-done`). */
  seatClosing: "seat-closing",
} as const;

/** Why an action (cancel, now, stop, stopTask, pending) was refused. An open set. */
const INBOX_ACTION_REFUSAL = {
  unknownId: "unknown-id",
  alreadyEntered: "already-entered",
  alreadyFinal: "already-final",
  questionOpen: "question-open",
  notWorking: "not-working",
  noInterrupt: "no-interrupt",
  /** Nothing between seatd and the seat's program can stop one task: a terminal seat, or an older launcher. */
  noTaskStop: "no-task-stop",
  /** The program, or seatd for a task that is one of its seats, said no; `detail` holds the words. */
  taskRefused: "task-refused",
  /** The request never reached the program, so the task goes on. */
  taskStopUnsent: "task-stop-unsent",
  /** The program was asked and gave no answer, also as it ended or was replaced, so the task may stop yet. */
  taskStopUnconfirmed: "task-stop-unconfirmed",
  seatGone: "seat-gone",
} as const;

/** One request line, read. A line seatd cannot take is a `refused`, carrying the id when a message's could be read. */
type InboxRequest =
  | {
      readonly kind: "message";
      readonly id: string;
      readonly text: string;
      readonly from: string;
      /** A program wrote it (`"program": true`): no person's words, and the seat's program is told so. */
      readonly isProgram?: boolean | undefined;
    }
  | { readonly kind: "status" | "cancel"; readonly id: string }
  | { readonly kind: "now"; readonly id: string; readonly acceptsQueued?: true }
  | { readonly kind: "stop" | "pending" }
  | { readonly kind: "stopTask"; readonly task: string }
  | { readonly kind: "hello" }
  | LineRefusal;

/**
 * Reads one request line, given without its trailing LF. A message's text comes back with CRLF and lone CR made LF
 * and otherwise as written; `from` defaults to `inbox`; a message is a person's unless it says `"program": true`;
 * unknown keys are ignored. A line over the limit, or one that is not one JSON object naming exactly one request, is a
 * refusal, and a message line seatd could never enter (a blank text, a control character other than tab and LF) is
 * `malformed` carrying its id.
 */
function readInboxLine(line: string): InboxRequest {
  if (LINE_ENCODER.encode(line).byteLength > INBOX_MAX_LINE_BYTES) {
    return refused(undefined, "too-large", `a line must be at most ${INBOX_MAX_LINE_BYTES} bytes`);
  }
  let parsed: JsonValue;
  try {
    // JSON.parse yields exactly the JSON value space, which is what JsonValue names.
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return refused(undefined, "malformed", "a line must be one JSON object");
    }
    throw error;
  }
  if (!isJsonObjectValue(parsed)) {
    return refused(undefined, "malformed", "a line must be one JSON object");
  }
  return readRequest(parsed);
}

/** Original clients accept done/refused for the action and follow delivery separately by ID. */
function originalActionAnswer(answer: InboxAnswer): InboxAnswer {
  if (answer.receipt === "queued") {
    return { now: answer.now, receipt: "done", delivery: "queued" };
  }
  return answer;
}

/** One answer as its line: JSON with every undefined field left out, then one LF. */
function inboxAnswerLine(answer: InboxAnswer): string {
  return `${JSON.stringify(answer)}\n`;
}

export type { InboxActionAnswer, InboxAnswer, InboxMessageAnswer } from "./inbox-answer.types.ts";
export type { InboxRequest };
export {
  INBOX_ACTION_REFUSAL,
  INBOX_HOLD,
  INBOX_MAX_LINE_BYTES,
  INBOX_PROTOCOL_VERSION,
  INBOX_REFUSAL,
  INBOX_REVISION,
  inboxAnswerLine,
  originalActionAnswer,
  readInboxLine,
};
