import { FOLDERS_APPLIED } from "../acp/acp-desktop-commands.policy.ts";
import { topLevelStringOf } from "./pipe-json-field.policy.ts";

/*
 * What one stream-json line says about what a pipe seat's program has open with Desktop (32-pipe-seats.md section
 * 2.1): a line of a turn (a user message it runs, its echo, a stream event or an assistant message), the `result` that
 * ends a turn, or a control request or answer with its id. A program replaced under the seat answers none of what it
 * left open, so the launcher keeps this ledger of it. A subagent's line (one with a `parent_tool_use_id`) is part of
 * the turn that started the subagent and opens none: a background subagent goes on writing after that turn's `result`,
 * and no `result` follows its lines, so reading them as a turn would leave one open with nothing running. A message
 * withdrawn (`cancel_async_message`) before the program started it is answered `cancelled: true`, and the translators
 * name it there (`message_uuid`); no `result` follows for it. The program shows Desktop each message it takes, into a
 * turn of its own or the running one, by echoing it under its uuid (`isReplay`), as Claude Code (`replayMerged`) and
 * the translators (`presentUserEntry`) do; a user line it writes is read for that uuid.
 */

const TURN_LINE_PREFIXES: readonly { readonly text: string; readonly type: string }[] = [
  { text: '{"type":"user"', type: "user" },
  { text: '{"type":"stream_event"', type: "stream_event" },
  { text: '{"type":"assistant"', type: "assistant" },
];
const TURN_LINE_TYPES: ReadonlySet<string> = new Set(["user", "stream_event", "assistant"]);
const RESULT_LINE_PREFIX = '{"type":"result"';
const TYPE_MARKER = '"type"';
const CONTROL_MARKER = '"control_';
const PARENT_MARKER = '"parent_tool_use_id"';
const SIDECHAIN_MARKER = '"isSidechain"';

/** One line as the ledger reads it. */
interface DesktopRequest {
  readonly kind: "request";
  readonly requestId: string;
  readonly subtype: string;
  readonly withdraws?: string | undefined;
  /** The line that asked, for a request the program was given. */
  readonly line?: string;
  /** Another request was still owed an answer under this id: no answer can be told to be this one's own. */
  readonly isIdShared?: boolean;
  /** The program took a later request that sets the same thing, so this one's value is an older word. */
  readonly isOvertaken?: boolean;
  onAccepted?(folder?: string): void;
  /** The program answered the request with an error. */
  onRefused?(): void;
  /** The program stopped before it answered, and the one after it is asked the same. */
  onAskedAgain?(): void;
}

/** What is done once the program answers a request of Desktop's: on success, and on an error. */
interface RequestAnswer {
  /** `folder` is the one the program says the session works in now, in its answer to a move (`set_cwd`). */
  accept(folder?: string): void;
  refuse?(): void;
  /** The program stopped before it answered, and its answer is now the next program's to give. */
  askedAgain?(): void;
}

type SeatLine =
  | { readonly kind: "turn"; readonly isUser?: true }
  | { readonly kind: "result" }
  | DesktopRequest
  | {
      readonly kind: "response";
      /** Whether the program took what was asked. */
      readonly isSuccess?: boolean;
      readonly requestId: string;
      readonly isCancelled?: true;
      readonly withdrawn?: string | undefined;
      /** The folder the program says the session works in now, once it moved it. */
      readonly folder?: string | undefined;
    }
  | { readonly kind: "cancel"; readonly requestId: string }
  | { readonly kind: "sessionState"; readonly state: "running" | "idle" }
  | { readonly kind: "message"; readonly uuid: string; readonly state: "waiting" | "begun" | "over" }
  | { readonly kind: "other" };

const OTHER: SeatLine = { kind: "other" };

type SeatFrame = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is SeatFrame {
  return typeof value === "object" && value !== null;
}

/** Whether a decoded frame is the seat's own top-level frame, not a subagent's or sidechain's. */
function isOwnFrame(frame: SeatFrame): boolean {
  const parent = frame.parent_tool_use_id;
  return frame.isSidechain !== true && (parent === undefined || parent === null);
}

function stringOf(record: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function recordOf(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<Record<string, unknown>> | undefined {
  const value = record[key];
  if (isRecord(value)) {
    return value;
  }
  return undefined;
}

function parsed(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (isRecord(value)) {
      return value;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

/** null is the translator's positive statement that this result belongs to no user, not a missing legacy field. */
function resultOwnerOfFrame(frame: SeatFrame | undefined): string | null | undefined {
  const owner = frame?.user_message_uuid;
  if (owner === null || typeof owner === "string") {
    return owner;
  }
  return undefined;
}

function controlLineOf(record: Readonly<Record<string, unknown>>): SeatLine {
  const type = stringOf(record, "type");
  if (type === "control_response") {
    const response = recordOf(record, "response");
    const requestId = stringOf(response, "request_id");
    if (requestId === undefined) {
      return OTHER;
    }
    const answer = response && recordOf(response, "response");
    if (response?.subtype === "success" && answer?.cancelled === true) {
      return { kind: "response", requestId, isCancelled: true, withdrawn: stringOf(answer, "message_uuid") };
    }
    // A folder that is not there (`set_cwd`) is answered success with this status, and the program stays where it was. A
    // permissions write whose rules the program does not enforce is answered with an error, and taken all the same.
    const isSuccess =
      (response?.subtype === "success" && answer?.status !== "rejected") ||
      response?.[FOLDERS_APPLIED] === true;
    return { kind: "response", requestId, isSuccess, folder: stringOf(answer, "cwd") };
  }
  const requestId = stringOf(record, "request_id");
  if (requestId === undefined) {
    return OTHER;
  }
  if (type === "control_cancel_request") {
    return { kind: "cancel", requestId };
  }
  if (type === "control_request") {
    const request = recordOf(record, "request");
    const subtype = stringOf(request, "subtype") ?? "";
    if (subtype === "cancel_async_message") {
      return { kind: "request", requestId, subtype, withdraws: stringOf(request, "message_uuid") };
    }
    return { kind: "request", requestId, subtype };
  }
  return OTHER;
}

/** A child reports progress and results to Desktop, but cannot open or close the parent turn. */
function turnLineOf(line: string, type: string, record?: Readonly<Record<string, unknown>>): SeatLine {
  if (record !== undefined || line.includes(PARENT_MARKER) || line.includes(SIDECHAIN_MARKER)) {
    const frame = record ?? parsed(line);
    if (frame?.isSidechain === true || stringOf(frame, "parent_tool_use_id") !== undefined) {
      return OTHER;
    }
  }
  if (type === "result") {
    return { kind: "result" };
  }
  if (type === "user") {
    return { kind: "turn", isUser: true };
  }
  return { kind: "turn" };
}

function sessionStateOf(record: Readonly<Record<string, unknown>>): SeatLine {
  const value = stringOf(record, "state");
  if (value === "running" || value === "requires_action") {
    return { kind: "sessionState", state: "running" };
  }
  if (value === "idle") {
    return { kind: "sessionState", state: "idle" };
  }
  return OTHER;
}

/** Where the program says a message it was given stands (`command_lifecycle`): in its queue or running, or over. */
function messageStateOf(record: Readonly<Record<string, unknown>>): SeatLine {
  const uuid = stringOf(record, "command_uuid");
  const state = stringOf(record, "state");
  if (uuid === undefined || state === undefined) {
    return OTHER;
  }
  if (state === "completed" || state === "cancelled") {
    return { kind: "message", uuid, state: "over" };
  }
  if (state === "started") {
    return { kind: "message", uuid, state: "begun" };
  }
  return { kind: "message", uuid, state: "waiting" };
}

/** Classifies one already-decoded top-level frame using the single own-frame rule across all child stdout readers. */
function seatLineOfFrame(frame: SeatFrame): SeatLine {
  const type = stringOf(frame, "type");
  if (type !== undefined && (type === "result" || TURN_LINE_TYPES.has(type))) {
    if (!isOwnFrame(frame)) {
      return OTHER;
    }
    if (type === "result") {
      return { kind: "result" };
    }
    if (type === "user") {
      return { kind: "turn", isUser: true };
    }
    return { kind: "turn" };
  }
  if (type === "system" && stringOf(frame, "subtype") === "session_state_changed") {
    return sessionStateOf(frame);
  }
  if (type === "command_lifecycle") {
    return messageStateOf(frame);
  }
  return controlLineOf(frame);
}

/** Reads one line, in either direction; handles any JSON key order while keeping a fast path for common lines. */
function seatLineOf(line: string): SeatLine {
  if (line.startsWith(RESULT_LINE_PREFIX)) {
    return turnLineOf(line, "result");
  }
  const prefixed = TURN_LINE_PREFIXES.find((prefix) => line.startsWith(prefix.text));
  if (prefixed !== undefined) {
    return turnLineOf(line, prefixed.type);
  }
  if (!(line.includes(TYPE_MARKER) || line.includes(CONTROL_MARKER))) {
    return OTHER;
  }
  const record = parsed(line);
  if (record === undefined) {
    return OTHER;
  }
  return seatLineOfFrame(record);
}

/** The uuid of a user message, its own top-level field, from its text or as much of it as has come. */
function uuidOfUserLine(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  return topLevelStringOf(text, "uuid");
}

/** Each UUID-less admission gets its own place even when two messages have identical content. */
interface AnonymousInput {
  readonly signature: bigint | undefined;
}

type InputKey = string | AnonymousInput;

function signatureOf(frame: Readonly<Record<string, unknown>> | undefined): bigint | undefined {
  if (frame?.message === undefined) {
    return undefined;
  }
  // Replays preserve the message and origin but add a UUID and session metadata. Keep no second copy of the body.
  return Bun.hash(JSON.stringify([frame.message, frame.origin]));
}

function inputKeyOf(line: string | undefined): InputKey {
  const uuid = uuidOfUserLine(line);
  if (uuid !== undefined) {
    return uuid;
  }
  return { signature: signatureOf(parsed(line ?? "")) };
}

/**
 * Whether the program still owes an answer under the id of Desktop's request `line`: `asked` holds what it owes. No
 * answer can then be told to be this request's own.
 */
function isAsked(asked: { has(requestId: string): boolean }, line: string): boolean {
  const read = seatLineOf(line);
  return read.kind === "request" && asked.has(read.requestId);
}

/** A program no longer owes Desktop an answer to its request `line`: the request leaves `asked`. */
function forgetAsked(asked: { delete(requestId: string): boolean }, line: string): void {
  const read = seatLineOf(line);
  if (read.kind === "request") {
    asked.delete(read.requestId);
  }
}

export type { AnonymousInput, DesktopRequest, InputKey, RequestAnswer, SeatFrame, SeatLine };
export {
  forgetAsked,
  inputKeyOf,
  isAsked,
  isOwnFrame,
  parsed as parsedSeatLine,
  recordOf,
  resultOwnerOfFrame,
  seatLineOf,
  seatLineOfFrame,
  signatureOf,
  uuidOfUserLine,
};
