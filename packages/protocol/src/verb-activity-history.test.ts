import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows, without } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { ACTIVITY_HISTORY_CAPABILITY, ACTIVITY_HISTORY_VERB } from "./verb-activity-history.ts";
import { SEAT_USAGE_CAPABILITY } from "./verb-seat-usage.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

/*
 * `activityHistory` on the wire (09-wire-protocol.md): one seat, a list of them or every seat, over the last minutes
 * asked; and each seat's record, from when it began, with the change still in force when those minutes began.
 */

const WORKING: JsonObject = { state: "working", at: 1_800_000_060_000 };
const IDLE: JsonObject = { state: "idle", at: 1_800_000_120_000 };
const HISTORY: JsonObject = { seat: "flip", since: 1_800_000_000_000, held: WORKING, changes: [IDLE] };

describe("activityHistory's arguments", () => {
  runArgumentRows(ACTIVITY_HISTORY_VERB.parseArguments, [
    { name: "nothing, which asks for every seat", args: {}, expected: accepts({}) },
    { name: "no arguments at all", args: undefined, expected: accepts({}) },
    { name: "one seat, the verb's target", args: { seat: "a" }, expected: accepts({ seat: "a" }) },
    { name: "a list of seats", args: { seats: ["a", "b"] }, expected: accepts({ seats: ["a", "b"] }) },
    {
      name: "the minutes back, with seats or without",
      args: { seats: ["a"], sinceMinutes: 30 },
      expected: accepts({ seats: ["a"], sinceMinutes: 30 }),
    },
    {
      name: "one seat and a list together",
      args: { seat: "a", seats: ["b"] },
      expected: refusal("name one seat or a list of seats, not both"),
    },
    {
      name: "minutes that are not a positive number",
      args: { sinceMinutes: 0 },
      expected: refusal("sinceMinutes must be a positive number of minutes"),
    },
    { name: "a seat that is not text", args: { seat: 4 }, expected: refusal("seat must be a string") },
  ]);
});

describe("activityHistory's reply", () => {
  runRows(ACTIVITY_HISTORY_VERB.readResult, [
    { name: "a seat's record", result: { seats: [HISTORY] }, expected: accepts({ seats: [HISTORY] }) },
    {
      name: "a record with no change in force before its window",
      result: { seats: [{ ...HISTORY, held: null }] },
      expected: accepts({ seats: [{ ...HISTORY, held: null }] }),
    },
    {
      name: "a state a newer daemon added, read as unknown",
      result: { seats: [{ ...HISTORY, changes: [{ state: "napping", at: 1 }] }] },
      expected: accepts({ seats: [{ ...HISTORY, changes: [{ state: "unknown", at: 1 }] }] }),
    },
    { name: "no seats", result: {}, expected: refusal("reply has no seats") },
    {
      name: "a record with no since",
      result: { seats: [without(HISTORY, "since")] },
      expected: refusal("reply has no since"),
    },
    {
      name: "held left out",
      result: { seats: [without(HISTORY, "held")] },
      expected: refusal("reply has no held"),
    },
    {
      name: "no changes",
      result: { seats: [without(HISTORY, "changes")] },
      expected: refusal("reply has no changes"),
    },
    {
      name: "a change with no time",
      result: { seats: [{ ...HISTORY, changes: [{ state: "idle" }] }] },
      expected: refusal("reply has no at"),
    },
  ]);
});

test("the hello lists activity-history after every capability it listed before", () => {
  expect(VERB_CAPABILITIES.indexOf(ACTIVITY_HISTORY_CAPABILITY)).toBe(
    VERB_CAPABILITIES.indexOf(SEAT_USAGE_CAPABILITY) + 1,
  );
});
