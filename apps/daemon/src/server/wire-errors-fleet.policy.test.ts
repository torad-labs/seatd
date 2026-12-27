import { describe, expect, test } from "bun:test";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import { describeGridFailure } from "./wire-errors.policy.ts";

/** The largest byte, which a screen hash renders as `ff`. */
const LARGEST_BYTE = 255;

describe("argument failures and wire encodings the server keeps", () => {
  test("a grid failure names its axis", () => {
    expect(describeGridFailure({ kind: "notANumber", axis: "cols" })).toBe("grid cols is not a number");
  });
  test("a hash renders as unsigned hex", () => {
    expect(renderScreenHash(LARGEST_BYTE)).toBe("ff");
    expect(renderScreenHash(0)).toBe("0");
  });
});
