import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { statusFailureOf } from "./status-verbs.handler.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

describe("status failures", () => {
  test("a status on a seat with no process names the seat", () => {
    expect(statusFailureOf({ kind: "unknownSeat", seat: seatNamed("builder-a") })).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
  });
});
