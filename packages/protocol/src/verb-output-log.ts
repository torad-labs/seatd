import { argumentsOf, rawField, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { BOUNDED_OUTPUT_LOG_CAPABILITY, parseOutputLogLimit, parseOutputLogPath } from "./output-log-path.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { isString, objectOf, requireNullable, requireString } from "./result-field-readers.ts";
import type { VerbShape as OutputLogVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly logOutput: OutputLogVerbShape<LogOutputArguments, LogOutputResult>;
  }
}

const CAPABILITY_PLACE = 23;
const BOUNDED_CAPABILITY_PLACE = 25;

/**
 * Offered when the daemon serves logOutput: output is appended until the log is stopped, the seat ends or
 * another file takes its place. Without maxBytes the entire stream is retained.
 */
export const OUTPUT_LOG_CAPABILITY = "output-log";

export interface LogOutputArguments {
  readonly seat: string;
  /** An absolute file to append to, created owner-only when missing; undefined stops the seat's log. */
  readonly path: string | undefined;
  /** The largest retained byte prefix, counting the existing file, without stopping the terminal stream. */
  readonly maxBytes?: number;
}

export interface LogOutputResult {
  readonly seat: string;
  /** The file the seat's output now goes to, or undefined when its log was stopped. */
  readonly outputLog: string | undefined;
}

export function parseLogOutput(args: JsonObject | undefined): ParseResult<LogOutputArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const path = parseOutputLogPath(rawField(present, "path"));
  if (!path.ok) {
    return path;
  }
  const limit = parseOutputLogLimit(rawField(present, "maxBytes"), path.value);
  if (!limit.ok) {
    return limit;
  }
  const result = { seat: seat.value, path: path.value };
  if (limit.value !== undefined) {
    return ok({ ...result, maxBytes: limit.value });
  }
  return ok(result);
}

export function readLogOutputResult(result: JsonValue): ParseResult<LogOutputResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const outputLog = requireNullable(shape.value, "outputLog", { isValue: isString });
  if (!outputLog.ok) {
    return outputLog;
  }
  return ok({ seat: seat.value, outputLog: outputLog.value });
}

/** The daemon writes the file. The host, a role and a seat may name one; an attach principal may not. */
export const LOG_OUTPUT_VERB: VerbSpec<LogOutputArguments, LogOutputResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: OUTPUT_LOG_CAPABILITY,
  addedCapabilities: [
    { capability: OUTPUT_LOG_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    { capability: BOUNDED_OUTPUT_LOG_CAPABILITY, place: BOUNDED_CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments: parseLogOutput,
  readResult: readLogOutputResult,
};
