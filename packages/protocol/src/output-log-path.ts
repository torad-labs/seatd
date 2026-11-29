import type { JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/** A path from the root, holding no NUL. */
const ABSOLUTE_PATH = /^\/[^\0]*$/u;

/** The longest path a log may name, in UTF-16 units: Linux's PATH_MAX. */
export const MAX_OUTPUT_LOG_PATH = 4096;

/** A caller may bound the diagnostic prefix without stopping the PTY output stream. */
export const BOUNDED_OUTPUT_LOG_CAPABILITY = "bounded-output-log";

/** An absolute path, NUL-free and at most PATH_MAX long: what an output log, at spawn or here, may name. */
export function parseOutputLogPath(value: JsonValue | undefined): ParseResult<string | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "string" || value.length > MAX_OUTPUT_LOG_PATH || !ABSOLUTE_PATH.test(value)) {
    return malformed(`an output log is an absolute path, NUL-free, at most ${MAX_OUTPUT_LOG_PATH} long`);
  }
  return ok(value);
}

/** A bound counts the whole file, including bytes already retained, and never truncates existing evidence. */
export function parseOutputLogLimit(
  value: JsonValue | undefined,
  path: string | undefined,
): ParseResult<number | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || path === undefined) {
    return malformed("a diagnostic byte limit requires an output file and a nonnegative safe integer");
  }
  return ok(value);
}
