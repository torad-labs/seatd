import { describe, expect, test } from "bun:test";
import { CAPACITY_WAIT_VERB } from "./verb-capacity-wait.ts";
import { VERB_ADDED_CAPABILITIES } from "./verbs.ts";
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
  });

  test("a deadline past the longest, or not a whole number, is malformed", () => {
    expect(CAPACITY_WAIT_VERB.parseArguments({ timeoutMs: MAX_WAIT_MS + 1 }).ok).toBe(false);
    expect(CAPACITY_WAIT_VERB.parseArguments({ timeoutMs: 1.5 }).ok).toBe(false);
  });
});

describe("waitCapacity's replies", () => {
  test("a reply reads as the counts the daemon made, under the caller's names", () => {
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
  });

  test("a state this build does not know reads as unknown, never as a slot", () => {
    const read = CAPACITY_WAIT_VERB.readResult({ ...AVAILABLE, state: "reserved" });
    expect(read.ok && read.value.state).toBe("unknown");
  });

  test("a reply whose counts are not numbers is one this build cannot read", () => {
    const wordCount = { ...AVAILABLE, occupied: "two" };
    expect(CAPACITY_WAIT_VERB.readResult(wordCount).ok).toBe(false);
  });

  test("capacity-wait takes the hello's place after seat-done", () => {
    expect(VERB_ADDED_CAPABILITIES.find((added) => added.capability === "capacity-wait")).toEqual({
      capability: "capacity-wait",
      place: 49,
      optIn: undefined,
    });
  });
});
