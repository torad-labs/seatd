import { describe, expect, test } from "bun:test";
import {
  newSeatNameRefusal,
  newSeatNameRefusalReason,
  parseSeatName,
  type SeatName,
  seatNameByteLength,
} from "./seat-name.ts";

// The canonical label rules, from legacy server/auth/Auth.kt:61-76 (SeatLabelContract).
const LATIN_1_SIZE = 256;
const CONTROL = /^\p{Cc}$/u;

/** The name as the parser brands it, failing the test when it is not a seat name at all. */
function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`not a seat name: ${raw}`);
  }
  return parsed.value;
}

describe("seat name", () => {
  test("the empty string alone gets the empty diagnostic", () => {
    expect(parseSeatName("")).toEqual({ ok: false, error: { kind: "empty" } });
  });

  test("addressing forbids exactly controls and the attach separator, at the first UTF-16 index", () => {
    const prefix = "sêat 🪑";
    for (let code = 0; code < LATIN_1_SIZE; code += 1) {
      const character = String.fromCodePoint(code);
      const forbidden = character === ":" || CONTROL.test(character);
      const raw = prefix + character;
      let expected: unknown = { ok: true, value: raw };
      if (forbidden) {
        expected = { ok: false, error: { kind: "forbiddenCharacter", index: prefix.length } };
      }
      expect<unknown>({ raw, parsed: parseSeatName(raw) }).toEqual({ raw, parsed: expected });
    }
    expect(parseSeatName("\u007f:")).toEqual({ ok: false, error: { kind: "forbiddenCharacter", index: 0 } });
  });
});

const MAX_BYTES = 64;
const ROOT_LONGEST_NAME_BYTES = 59;

describe("a new seat's name", () => {
  test("the same UTF-8 limit applies from ASCII through astral characters, even under a roomy root", () => {
    const atBound = "é".repeat(MAX_BYTES / 2);
    const withPair = `${atBound.slice(0, -2)}🪑`;
    expect(seatNameByteLength(withPair)).toBe(MAX_BYTES);
    expect(newSeatNameRefusal(seatNamed(atBound))).toBeUndefined();
    expect(newSeatNameRefusal(seatNamed(withPair))).toBeUndefined();
    const over = newSeatNameRefusal(seatNamed(`${withPair}a`), MAX_BYTES + 2);
    expect(over).toEqual({ kind: "tooLong", bytes: 65 });
    expect(over && newSeatNameRefusalReason(over)).toBe(
      "seat name is 65 bytes, longer than the 64 a seat may have",
    );
    // U+FFFD takes three bytes. Length takes precedence over the malformed surrogate.
    expect(newSeatNameRefusal(seatNamed(`${atBound}\ud800`))).toEqual({ kind: "tooLong", bytes: 67 });
  });

  test("the socket path can impose a smaller byte ceiling; the refusal reports it without echoing the name", () => {
    const longest = ROOT_LONGEST_NAME_BYTES;
    const fits = "x".repeat(longest);
    expect(newSeatNameRefusal(seatNamed(fits), longest)).toBeUndefined();
    const refusal = newSeatNameRefusal(seatNamed(`${fits}é`), longest);
    expect(refusal).toEqual({ kind: "pastInboxSocket", bytes: 61, longest });
    expect(refusal && newSeatNameRefusalReason(refusal)).toBe(
      "seat name is 61 bytes, and its inbox socket would pass this host's socket path limit under this root: the longest name that fits is 59 bytes",
    );
  });

  test("lone halves may address a seat but creation points to the first unpaired UTF-16 unit", () => {
    const afterPair = newSeatNameRefusal(seatNamed("🪑\udc00\ud800"));
    expect(afterPair).toEqual({ kind: "loneSurrogate", index: 2 });
    expect(afterPair && newSeatNameRefusalReason(afterPair)).toBe(
      "seat name holds a lone UTF-16 surrogate at index 2, which a seat's environment cannot carry",
    );
    expect(newSeatNameRefusal(seatNamed("\udc00b"))).toEqual({ kind: "loneSurrogate", index: 0 });
    expect(newSeatNameRefusal(seatNamed("ab\ud800c"))).toEqual({ kind: "loneSurrogate", index: 2 });
    expect(newSeatNameRefusal(seatNamed("ab\ud83d"))).toEqual({ kind: "loneSurrogate", index: 2 });
  });

  test("inbox paths cannot escape via a slash or a dot segment", () => {
    const traversal = { kind: "pathTraversal" } as const;
    expect(newSeatNameRefusal(seatNamed("."))).toEqual(traversal);
    expect(newSeatNameRefusal(seatNamed(".."))).toEqual(traversal);
    expect(newSeatNameRefusal(seatNamed("../outside"))).toEqual(traversal);
    expect(newSeatNameRefusal(seatNamed("group/seat"))).toEqual(traversal);
    expect(newSeatNameRefusal(seatNamed("group.seat"))).toBeUndefined();
  });

  test("an episode id may address a seat but not name it", () => {
    expect(newSeatNameRefusal(seatNamed("seat_42"))).toEqual({ kind: "reservedSeatId" });
  });
});
