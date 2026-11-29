import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows, without } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { SEAT_USAGE_CAPABILITY, SEAT_USAGE_VERB } from "./verb-seat-usage.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

/*
 * `seatUsage` on the wire (28-seat-groups.md): the seats it is asked for, and each seat's figures read from its own
 * scope, or the reason in their place. Whether a name is a seat the daemon runs is the daemon's to judge.
 */

const FIGURES: JsonObject = {
  seat: "files",
  scope: "seatd-spawn-files-0001.scope",
  memoryBytes: 100_663_296,
  cpuUsec: 4_500_000,
  cpuUserUsec: 4_100_000,
  cpuSystemUsec: 400_000,
  tasks: 3,
  memoryHigh: 4_294_967_296,
  memoryMax: null,
};

describe("seatUsage's arguments", () => {
  runArgumentRows(SEAT_USAGE_VERB.parseArguments, [
    { name: "no seats, which asks for every seat", args: {}, expected: accepts({}) },
    { name: "no arguments at all", args: undefined, expected: accepts({}) },
    { name: "the seats named", args: { seats: ["a", "b"] }, expected: accepts({ seats: ["a", "b"] }) },
    {
      name: "seats that are not a list",
      args: { seats: "a" },
      expected: refusal("seats must be an array of strings"),
    },
    {
      name: "a seat that is not a string",
      args: { seats: ["a", true] },
      expected: refusal("seats must contain only strings"),
    },
  ]);
});

describe("seatUsage's reply", () => {
  runRows(SEAT_USAGE_VERB.readResult, [
    {
      name: "a seat's figures, a cap it holds none of null",
      result: { seats: [FIGURES] },
      expected: accepts({ seats: [FIGURES] }),
    },
    {
      name: "a seat whose figures could not be read, with the reason in their place",
      result: { seats: [{ seat: "gone", reason: "the seat has exited" }] },
      expected: accepts({ seats: [{ seat: "gone", reason: "the seat has exited" }] }),
    },
    { name: "no seats", result: {}, expected: refusal("reply has no seats") },
    {
      name: "a seat with no name",
      result: { seats: [without(FIGURES, "seat")] },
      expected: refusal("reply has no seat"),
    },
    {
      name: "figures without tasks",
      result: { seats: [without(FIGURES, "tasks")] },
      expected: refusal("reply has no tasks"),
    },
    {
      name: "a cap left out rather than sent as null",
      result: { seats: [without(FIGURES, "memoryMax")] },
      expected: refusal("reply has no memoryMax"),
    },
    {
      name: "figures a host sums over the processes it sees, which says so",
      result: { seats: [FIGURES], accounting: "summed" },
      expected: accepts({ seats: [FIGURES], accounting: "summed" }),
    },
    {
      name: "an accounting that is not summed",
      result: { seats: [FIGURES], accounting: "kept" },
      expected: refusal("reply's accounting is not summed"),
    },
    {
      name: "a reason that is not text",
      result: { seats: [{ seat: "gone", reason: 4 }] },
      expected: refusal("reply has no reason"),
    },
  ]);
});

test("the hello lists seat-usage after every capability it listed before", () => {
  expect(VERB_CAPABILITIES.indexOf(SEAT_USAGE_CAPABILITY)).toBe(VERB_CAPABILITIES.indexOf("work-label") + 1);
});
