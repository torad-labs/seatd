import { describe, expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { submitFailureOf } from "./submit-verbs.handler.ts";

const EPISODE = parseSeatId("seat_7");
if (EPISODE === undefined) {
  throw new Error("expected valid episode id");
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

describe("submit failures", () => {
  test("a submit on a gone seat names the screen", () => {
    expect(submitFailureOf({ kind: "seatGone", seat: seatNamed("ghost") }, "ghost")).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "no screen for seat: ghost",
    });
  });
  test("a refused terminal is BACKEND_DENIED, never an unknown seat, and does not claim nothing was sent", () => {
    const failure = submitFailureOf(
      { kind: "inputRefused", seat: seatNamed("eli-1"), reason: "holderLost" },
      "eli-1",
    );
    expect(failure.code).toBe("BACKEND_DENIED");
    expect(failure.reason).toContain("holderLost");
    expect(failure.reason).not.toContain("nothing was");
  });
  test("a closing seat is BACKEND_DENIED with seat-closing and says nothing was typed", () => {
    expect(
      submitFailureOf({ kind: "seatClosing", seat: seatNamed("eli-1"), episode: EPISODE }, "eli-1"),
    ).toEqual({
      code: "BACKEND_DENIED",
      reason:
        "seat-closing: seat eli-1 recorded its Done for seat_7 and its run is ending; start or resume it to send more; nothing was typed",
    });
  });
  test("a paste marker fails the spawn code with the legacy text", () => {
    expect(submitFailureOf({ kind: "pasteMarkerInText" }, "ghost")).toEqual({
      code: "SPAWN_FAILED",
      reason: "submit text must not contain the bracketed-paste END marker ([201~)",
    });
  });
});
