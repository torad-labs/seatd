import { argumentsOf } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "./limits.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/**
 * A waiting verb is an extension's verb whose reply waits on a seat or a screen (docs/agent-integration.md,
 * Waiting verbs). Its deadline rides in its arguments under this key. The daemon reads it for every
 * waiting verb, so no extension takes the name for an argument of its own.
 */
export const WAIT_TIMEOUT_ARGUMENT = "timeoutMs";

/**
 * The longest deadline a waiting verb may ask for: the idle lease, which a verb being answered suspends, so a
 * wait never outlives what an idle connection would be allowed.
 */
export const MAX_WAIT_MS: number = AUTHENTICATED_IDLE_TIMEOUT_MS;

/**
 * How long past a waiting verb's deadline the daemon may take to answer it. The extension answers first,
 * and the daemon refuses the call `BACKEND_DENIED` itself once this much more has passed.
 */
export const WAIT_ANSWER_GRACE_MS = 1000;

/**
 * A waiting verb's deadline in milliseconds. Absent or `null`, it is the longest one, `MAX_WAIT_MS`.
 * Anything but a whole number from 0 to `MAX_WAIT_MS` is `MALFORMED`: a deadline the caller got wrong is
 * never stretched or cut to fit.
 */
export function parseWaitTimeout(args: JsonObject | undefined): ParseResult<number> {
  const value = argumentsOf(args)[WAIT_TIMEOUT_ARGUMENT];
  if (value === undefined || value === null) {
    return ok(MAX_WAIT_MS);
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WAIT_MS) {
    return malformed(
      `${WAIT_TIMEOUT_ARGUMENT} must be a whole number of milliseconds from 0 to ${MAX_WAIT_MS}`,
    );
  }
  return ok(value);
}
