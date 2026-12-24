import { describe, expect, test } from "bun:test";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "./limits.ts";
import { malformed, type ParseResult } from "./protocol-result.ts";
import { MAX_WAIT_MS, parseWaitTimeout, WAIT_TIMEOUT_ARGUMENT } from "./waits.ts";

/** A deadline in range that is not a whole number of milliseconds. */
const FRACTIONAL_MS = 1.5;

const REFUSAL: ParseResult<number> = malformed(
  `timeoutMs must be a whole number of milliseconds from 0 to ${MAX_WAIT_MS}`,
);

describe("a waiting verb's deadline", () => {
  test("only whole milliseconds within the idle lease are valid; omission selects the full lease", () => {
    expect(WAIT_TIMEOUT_ARGUMENT).toBe("timeoutMs");
    expect(MAX_WAIT_MS).toBe(AUTHENTICATED_IDLE_TIMEOUT_MS);
    for (const input of [undefined, {}, { timeoutMs: null }, { timeoutMs: MAX_WAIT_MS }]) {
      expect(parseWaitTimeout(input)).toEqual({ ok: true, value: MAX_WAIT_MS });
    }
    expect(parseWaitTimeout({ timeoutMs: 0 })).toEqual({ ok: true, value: 0 });
    expect(parseWaitTimeout({ timeoutMs: 1500, seat: "builder-a" })).toEqual({ ok: true, value: 1500 });
    for (const timeoutMs of [-1, MAX_WAIT_MS + 1, FRACTIONAL_MS, "1000", true, [MAX_WAIT_MS], { ms: 1 }]) {
      expect(parseWaitTimeout({ timeoutMs })).toEqual(REFUSAL);
    }
  });
});
