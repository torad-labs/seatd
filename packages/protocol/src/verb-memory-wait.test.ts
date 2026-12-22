import { describe, expect, test } from "bun:test";
import type { JsonObject } from "./json-value.types.ts";
import { MEMORY_WAIT_VERB, writeMemoryWait } from "./verb-memory-wait.ts";
import { VERB_ADDED_CAPABILITIES } from "./verbs.ts";
import { MAX_WAIT_MS } from "./waits.ts";

/** 14 GiB. */
const LEVEL_BYTES = 15_032_385_536;
const TIMEOUT_MS = 1000;

/** A reply as a daemon that held the caller until memory was low sends it. */
const LOW = { met: true, availableBytes: 15_000_000_000, totalBytes: 67_000_000_000, waited: true };

describe("waitMemory's arguments", () => {
  test("name one side of one level, and a waiting verb's deadline", () => {
    expect(MEMORY_WAIT_VERB.parseArguments({ belowBytes: LEVEL_BYTES })).toEqual({
      ok: true,
      value: { level: { side: "below", bytes: LEVEL_BYTES }, timeoutMs: MAX_WAIT_MS },
    });
    expect(MEMORY_WAIT_VERB.parseArguments({ atLeastBytes: LEVEL_BYTES, timeoutMs: 0 })).toEqual({
      ok: true,
      value: { level: { side: "atLeast", bytes: LEVEL_BYTES }, timeoutMs: 0 },
    });
  });

  test("as a client writes them read back as the same request", () => {
    for (const side of ["below", "atLeast"] as const) {
      const request = { level: { side, bytes: LEVEL_BYTES }, timeoutMs: TIMEOUT_MS };
      expect(MEMORY_WAIT_VERB.parseArguments(writeMemoryWait(request))).toEqual({ ok: true, value: request });
    }
  });

  test("with no level, both, or one that is not a whole number of bytes above 0 are malformed", () => {
    const refused: readonly JsonObject[] = [
      {},
      { belowBytes: LEVEL_BYTES, atLeastBytes: LEVEL_BYTES },
      { belowBytes: 0 },
      { belowBytes: -1 },
      { atLeastBytes: 1.5 },
      { belowBytes: "14G" },
      { atLeastBytes: null },
      { belowBytes: LEVEL_BYTES, timeoutMs: MAX_WAIT_MS + 1 },
    ];
    for (const args of refused) {
      expect(MEMORY_WAIT_VERB.parseArguments(args)).toMatchObject({
        ok: false,
        error: { code: "MALFORMED" },
      });
    }
  });
});

describe("waitMemory's replies", () => {
  test("read as the figure the daemon judged, with no total where the host gives none", () => {
    expect(MEMORY_WAIT_VERB.readResult(LOW)).toEqual({
      ok: true,
      value: { isMet: true, availableBytes: 15_000_000_000, totalBytes: 67_000_000_000, hasWaited: true },
    });
    expect(MEMORY_WAIT_VERB.readResult({ ...LOW, totalBytes: null })).toMatchObject({
      ok: true,
      value: { totalBytes: undefined },
    });
  });

  test("with a figure missing or not a number are ones this build cannot read", () => {
    expect(MEMORY_WAIT_VERB.readResult({ ...LOW, availableBytes: "15G" }).ok).toBe(false);
    expect(MEMORY_WAIT_VERB.readResult({ met: true, availableBytes: 1, waited: true }).ok).toBe(false);
  });
});

test("memory-wait takes the hello's place after delivery-state-wait, so an older client's list only grows at its end", () => {
  expect(VERB_ADDED_CAPABILITIES.at(-1)).toEqual({ capability: "memory-wait", place: 63, optIn: undefined });
  expect(VERB_ADDED_CAPABILITIES.at(-2)?.capability).toBe("delivery-state-wait");
});
