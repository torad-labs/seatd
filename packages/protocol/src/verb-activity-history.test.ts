import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { ACTIVITY_HISTORY_VERB } from "./verb-activity-history.ts";

/*
 * `activityHistory` on the wire (09-wire-protocol.md): one seat, a list of them or every seat, over the last minutes
 * asked; and each seat's record, from when it began, with the change still in force when those minutes began.
 */

const WORKING: JsonObject = { state: "working", at: 1_800_000_060_000 };
const IDLE: JsonObject = { state: "idle", at: 1_800_000_120_000 };
const HISTORY: JsonObject = { seat: "flip", since: 1_800_000_000_000, held: WORKING, changes: [IDLE] };

test("a history target is one seat, a list, or absent, never a mixture", () => {
  const parse = ACTIVITY_HISTORY_VERB.parseArguments;
  expect<unknown>(parse(undefined)).toStrictEqual(accepts({}));
  expect<unknown>(parse({ seat: "a" })).toStrictEqual(accepts({ seat: "a" }));
  expect<unknown>(parse({ seats: ["b"], seat: "a" })).toEqual(
    refusal("name one seat or a list of seats, not both"),
  );
  expect<unknown>(parse({ seat: 4 })).toEqual(refusal("seat must be a string"));
  expect<unknown>(parse({ seats: ["a", false] })).toEqual(refusal("seats must contain only strings"));
});

test("history takes only finite, positive time windows", () => {
  const range = { seats: ["a", "b"], sinceMinutes: 30 };
  expect<unknown>(ACTIVITY_HISTORY_VERB.parseArguments(range)).toStrictEqual(accepts(range));
  for (const sinceMinutes of [0, -1, Number.POSITIVE_INFINITY, "30"]) {
    expect<unknown>(ACTIVITY_HISTORY_VERB.parseArguments({ ...range, sinceMinutes })).toEqual(
      refusal("sinceMinutes must be a positive number of minutes"),
    );
  }
});

describe("activityHistory's reply", () => {
  test("future states fall back in place, preserving the rest of the window and its empty baseline", () => {
    const row = { ...HISTORY, held: null, changes: [IDLE, { state: "napping", at: 1 }] };
    expect<unknown>(ACTIVITY_HISTORY_VERB.readResult({ seats: [row, HISTORY] })).toEqual(
      accepts({ seats: [{ ...row, changes: [IDLE, { state: "unknown", at: 1 }] }, HISTORY] }),
    );
  });

  test("history requires the complete time window and each change's state and time", () => {
    const read = ACTIVITY_HISTORY_VERB.readResult;
    expect(requiredFieldViolations((row) => read({ seats: [row] }), HISTORY)).toEqual([]);
    expect(
      requiredFieldViolations((row) => read({ seats: [{ ...HISTORY, changes: [row] }] }), IDLE, {
        enumerated: ["state"],
      }),
    ).toEqual([]);
  });
});
