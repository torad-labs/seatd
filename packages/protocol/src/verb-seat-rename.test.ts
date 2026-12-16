import { describe, expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import { PIPE_SEAT_RENAME_CAPABILITY, SEAT_RENAME_VERB } from "./verb-seat-rename.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

/*
 * `seatRename` and what the hello says of it: a daemon that renames a running pipe seat, and keeps the name while its
 * launcher registers the same process again, says so with `pipe-seat-rename`, after `capacity-wait`, so a program
 * that manages pipe seats knows before it asks.
 */

describe("the hello of a daemon that renames pipe seats", () => {
  test("names pipe-seat-rename in the place after capacity-wait", () => {
    expect(SEAT_RENAME_VERB.addedCapabilities).toContainEqual({
      capability: PIPE_SEAT_RENAME_CAPABILITY,
      place: 50,
      optIn: undefined,
    });
    const hello = helloCapabilities(VERB_CAPABILITIES);
    expect(hello.indexOf(PIPE_SEAT_RENAME_CAPABILITY)).toBe(hello.indexOf("capacity-wait") + 1);
  });

  test("still names seat-rename where it always did", () => {
    expect(SEAT_RENAME_VERB.addedCapabilities).toContainEqual({
      capability: "seat-rename",
      place: 36,
      optIn: undefined,
    });
  });
});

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
