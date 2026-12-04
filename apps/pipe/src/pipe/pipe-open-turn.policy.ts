/*
 * What one stream-json line says about what a pipe seat's program has open with Desktop (32-pipe-seats.md section
 * 2.1): a line of a turn (a user message it runs, its echo, a stream event or an assistant message), the `result` that
 * ends a turn, or a control request or answer with its id. A program replaced under the seat answers none of what it
 * left open, so the launcher keeps this ledger of it. A subagent's line (one with a `parent_tool_use_id`) is part of
 * the turn that started the subagent and opens none: a background subagent goes on writing after that turn's `result`,
 * and no `result` follows its lines, so reading them as a turn would leave one open with nothing running.
 */

const TURN_LINE_PREFIXES: readonly string[] = [
  '{"type":"user"',
  '{"type":"stream_event"',
  '{"type":"assistant"',
];
const TURN_LINE_TYPES: ReadonlySet<string> = new Set(["user", "stream_event", "assistant"]);
const RESULT_LINE_PREFIX = '{"type":"result"';
const TYPE_MARKER = '"type"';
const CONTROL_MARKER = '"control_';
const PARENT_MARKER = '"parent_tool_use_id"';
const NO_PARENT_MARKER = '"parent_tool_use_id":null';

/** One line as the ledger reads it. */
type SeatLine =
  | { readonly kind: "turn" }
  | { readonly kind: "result" }
  | { readonly kind: "request"; readonly requestId: string; readonly subtype: string }
  | { readonly kind: "response"; readonly requestId: string }
  | { readonly kind: "cancel"; readonly requestId: string }
  | { readonly kind: "other" };

const OTHER: SeatLine = { kind: "other" };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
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

function controlLineOf(record: Readonly<Record<string, unknown>>): SeatLine {
  const type = stringOf(record, "type");
  if (type === "control_response") {
    const requestId = stringOf(recordOf(record, "response"), "request_id");
    if (requestId !== undefined) {
      return { kind: "response", requestId };
    }
    return OTHER;
  }
  const requestId = stringOf(record, "request_id");
  if (requestId === undefined) {
    return OTHER;
  }
  if (type === "control_cancel_request") {
    return { kind: "cancel", requestId };
  }
  if (type === "control_request") {
    return { kind: "request", requestId, subtype: stringOf(recordOf(record, "request"), "subtype") ?? "" };
  }
  return OTHER;
}

/** A line of a turn, unless a subagent wrote it: the fast path reads the main chain's marker without parsing. */
function turnLineOf(line: string, record?: Readonly<Record<string, unknown>>): SeatLine {
  if (!line.includes(PARENT_MARKER) || line.includes(NO_PARENT_MARKER)) {
    return { kind: "turn" };
  }
  if (stringOf(record ?? parsed(line), "parent_tool_use_id") !== undefined) {
    return OTHER;
  }
  return { kind: "turn" };
}

/** Reads one line, in either direction; handles any JSON key order while keeping a fast path for common lines. */
function seatLineOf(line: string): SeatLine {
  if (line.startsWith(RESULT_LINE_PREFIX)) {
    return { kind: "result" };
  }
  if (TURN_LINE_PREFIXES.some((prefix) => line.startsWith(prefix))) {
    return turnLineOf(line);
  }
  if (!(line.includes(TYPE_MARKER) || line.includes(CONTROL_MARKER))) {
    return OTHER;
  }
  const record = parsed(line);
  if (record === undefined) {
    return OTHER;
  }
  const type = stringOf(record, "type");
  if (type === "result") {
    return { kind: "result" };
  }
  if (type !== undefined && TURN_LINE_TYPES.has(type)) {
    return turnLineOf(line, record);
  }
  return controlLineOf(record);
}

export { seatLineOf };
