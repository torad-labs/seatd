import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { SEAT_USAGE_VERB } from "./verb-seat-usage.ts";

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

test("an invalid seat selector cannot widen a usage request to the entire fleet", () => {
  const read = SEAT_USAGE_VERB.parseArguments;
  expect<unknown>(read(undefined)).toStrictEqual(accepts({}));
  expect<unknown>(read({ seats: ["a", "b"] })).toStrictEqual(accepts({ seats: ["a", "b"] }));
  expect<unknown>(read({ seats: ["a", true] })).toEqual(refusal("seats must contain only strings"));
});

describe("seatUsage's reply", () => {
  test("a scoped seat needs every counter and both caps, even a null cap", () => {
    expect(requiredFieldViolations((row) => SEAT_USAGE_VERB.readResult({ seats: [row] }), FIGURES)).toEqual(
      [],
    );
  });

  const gap = { seat: "gone", reason: "the seat has exited" };
  test("summed accounting changes only the marker, never the order of figures and gaps", () => {
    const read = SEAT_USAGE_VERB.readResult;
    const seats = [FIGURES, gap];
    expect<unknown>(read({ seats })).toStrictEqual(accepts({ seats }));
    expect<unknown>(read({ seats, accounting: "summed" })).toEqual(accepts({ seats, accounting: "summed" }));
    expect<unknown>(read({ seats, accounting: "kept" })).toEqual(refusal("reply's accounting is not summed"));
  });

  test("a missing list or a malformed gap after valid counters invalidates the reply", () => {
    const read = SEAT_USAGE_VERB.readResult;
    expect<unknown>(read({})).toEqual(refusal("reply has no seats"));
    expect<unknown>(read({ seats: [FIGURES, { ...gap, reason: 4 }] })).toEqual(
      refusal("reply has no reason"),
    );
  });
});
