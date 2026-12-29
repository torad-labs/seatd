import { describe, expect, test } from "bun:test";
import { SEAT_RENAME_VERB } from "./verb-seat-rename.ts";

describe("a rename's answer", () => {
  test("reads the new name, the old one and the name the process was launched under", () => {
    const read = SEAT_RENAME_VERB.readResult({
      seat: "desk-reviews",
      from: "desk",
      launchedAs: "desk",
      sessionNamed: false,
    });
    expect(read).toEqual({
      ok: true,
      value: { seat: "desk-reviews", from: "desk", launchedAs: "desk", isSessionNamed: false },
    });
  });
});
