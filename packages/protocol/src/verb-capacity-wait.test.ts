import { describe, expect, test } from "bun:test";
import { CAPACITY_WAIT_VERB } from "./verb-capacity-wait.ts";
import { MAX_WAIT_MS } from "./waits.ts";

/** A reply as a daemon that counted one free slot of three sends it. */
const AVAILABLE = {
  state: "available",
  occupied: 2,
  survivors: 0,
  maxSeats: 3,
  survivorsKnown: true,
  waited: true,
  waiters: 1,
};

describe("waitCapacity's arguments", () => {
  test("a deadline is a waiting verb's: absent is the longest, and 0 only looks", () => {
    expect(CAPACITY_WAIT_VERB.parseArguments(undefined)).toEqual({
      ok: true,
      value: { timeoutMs: MAX_WAIT_MS },
    });
    expect(CAPACITY_WAIT_VERB.parseArguments({ timeoutMs: 0 })).toEqual({
      ok: true,
      value: { timeoutMs: 0 },
    });

    expect(CAPACITY_WAIT_VERB.parseArguments({ timeoutMs: MAX_WAIT_MS + 1 }).ok).toBe(false);
    expect(CAPACITY_WAIT_VERB.parseArguments({ timeoutMs: 1.5 }).ok).toBe(false);
  });
});

describe("waitCapacity's replies", () => {
  test("capacity replies allow a future state but never a nonnumeric occupancy", () => {
    expect(CAPACITY_WAIT_VERB.readResult(AVAILABLE)).toEqual({
      ok: true,
      value: {
        state: "available",
        occupied: 2,
        survivors: 0,
        maxSeats: 3,
        isSurvivorSetKnown: true,
        hasWaited: true,
        waiters: 1,
      },
    });
    const read = CAPACITY_WAIT_VERB.readResult({ ...AVAILABLE, state: "reserved" });
    expect(read.ok && read.value.state).toBe("unknown");
    const wordCount = { ...AVAILABLE, occupied: "two" };
    expect(CAPACITY_WAIT_VERB.readResult(wordCount).ok).toBe(false);
  });
});
