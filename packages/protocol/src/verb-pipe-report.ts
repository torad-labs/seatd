import { requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/** A pipe seat's process lifecycle events sent by its launcher via `pipeReport`. */
const MAX_REASON_LENGTH = 1024;
const MAX_EXIT_CODE = 255;

type PipeReportEvent =
  | { readonly kind: "started"; readonly pid: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "exited"; readonly code: number | undefined; readonly signal: string | undefined }
  /** `keepsConversation`: the program that comes goes on with the same conversation, as after a model switch. */
  | { readonly kind: "replacing"; readonly keepsConversation?: true }
  /** `conversationSince`: the replacement generation the running conversation began in; absent from older launchers. */
  | { readonly kind: "replaced"; readonly pid: number; readonly conversationSince?: number };

interface PipeReportArguments {
  readonly seat: string;
  readonly token: string;
  readonly event: PipeReportEvent;
  /** The replacement generation the launcher reports, absent from older launchers. */
  readonly replacement?: number | undefined;
}

function isPid(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function optionalString(value: JsonValue | undefined, refusal: string): ParseResult<string | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "string") {
    return malformed(refusal);
  }
  return ok(value);
}

/** A replacement generation: a count, absent from a launcher that sends none. */
function optionalGeneration(value: JsonValue | undefined, refusal: string): ParseResult<number | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return malformed(refusal);
  }
  return ok(value);
}

function parseReplaced(fields: JsonObject, pid: number): ParseResult<PipeReportEvent> {
  const conversationSince = optionalGeneration(
    fields.conversationSince,
    "pipeReport conversationSince must be a non-negative safe integer",
  );
  if (!conversationSince.ok) {
    return conversationSince;
  }
  if (conversationSince.value === undefined) {
    return ok({ kind: "replaced", pid });
  }
  return ok({ kind: "replaced", pid, conversationSince: conversationSince.value });
}

function parseExitCode(value: JsonValue | undefined): ParseResult<number | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_EXIT_CODE) {
    return malformed(`pipeReport code must be an integer from 0 to ${MAX_EXIT_CODE}`);
  }
  return ok(value);
}

function parseExited(fields: JsonObject): ParseResult<PipeReportEvent> {
  const code = parseExitCode(fields.code);
  if (!code.ok) {
    return code;
  }
  const signal = optionalString(fields.signal, "pipeReport signal must be a signal's name");
  if (!signal.ok) {
    return signal;
  }
  return ok({ kind: "exited", code: code.value, signal: signal.value });
}

function parsePipeReportEvent(fields: JsonObject): ParseResult<PipeReportEvent> {
  const event = requireStringField(fields, "event");
  if (!event.ok) {
    return event;
  }
  if (event.value === "started" || event.value === "replaced") {
    if (!isPid(fields.pid)) {
      return malformed(`pipeReport ${event.value} needs a positive safe integer pid`);
    }
    if (event.value === "replaced") {
      return parseReplaced(fields, fields.pid);
    }
    return ok({ kind: "started", pid: fields.pid });
  }
  if (event.value === "failed") {
    const reason = requireStringField(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ kind: "failed", reason: reason.value.slice(0, MAX_REASON_LENGTH) });
  }
  if (event.value === "exited") {
    return parseExited(fields);
  }
  if (event.value === "replacing") {
    return ok({ kind: "replacing", ...(fields.keepsConversation === true && { keepsConversation: true }) });
  }
  return malformed(`unknown pipeReport event: ${event.value}`);
}

export type { PipeReportArguments, PipeReportEvent };
export { isPid, optionalGeneration, optionalString, parsePipeReportEvent };
