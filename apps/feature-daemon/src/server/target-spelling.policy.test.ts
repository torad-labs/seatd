import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { spelledAsCalled } from "./target-spelling.policy.ts";

/*
 * A call that named a renamed seat by its new name is answered as it named it (33-session-names.md section 5): its
 * reply's `seat`, and the label every frame of the stream it opens carries.
 */

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

const SPELLING = { seat: seatNamed("eli-1"), spelled: seatNamed("seatd-dev-composer") };

describe("an outcome spelled as the call named its seat", () => {
  test("a reply naming the launched seat names it as the call did, and one naming another seat is as it is", () => {
    expect(spelledAsCalled({ kind: "reply", result: { seat: "eli-1", isAlive: true } }, SPELLING)).toEqual({
      kind: "reply",
      result: { seat: "seatd-dev-composer", isAlive: true },
    });
    const other = { kind: "reply", result: { seat: "eli-2" } } as const;
    expect(spelledAsCalled(other, SPELLING)).toEqual(other);
  });

  test("a stream it opens carries the call's name on every frame", () => {
    expect(
      spelledAsCalled({ kind: "subscribeStream", seat: SPELLING.seat, isExitDetailed: false }, SPELLING),
    ).toEqual({
      kind: "subscribeStream",
      seat: SPELLING.seat,
      isExitDetailed: false,
      label: SPELLING.spelled,
    });
  });

  test("a call that named the seat by its launched name, and a refusal, are as they are", () => {
    const reply = { kind: "reply", result: { seat: "eli-1" } } as const;
    expect(spelledAsCalled(reply, undefined)).toEqual(reply);
    const refused = {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "unknown seat: x" },
    } as const;
    expect(spelledAsCalled(refused, SPELLING)).toEqual(refused);
  });
});
