import { describe, expect, test } from "bun:test";
import { SEAT_RENAME_VERB } from "./verb-seat-rename.ts";

/*
 * `seatRename` and what the hello says of it: a daemon that renames a running pipe seat, and keeps the name while its
 * launcher registers the same process again, says so with `pipe-seat-rename`, after `capacity-wait`, so a program
 * that manages pipe seats knows before it asks.
 */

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
