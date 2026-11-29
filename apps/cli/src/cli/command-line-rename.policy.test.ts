import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

/*
 * `seatd rename` from the command line (33-session-names.md section 5): the seat, by any name it answers to, and the
 * name it is called by from now on.
 */

describe("rename", () => {
  test("carries the seat and its new name", () => {
    expect(commandOf("rename", "eli-1", "seatd-dev-composer")).toEqual({
      name: "rename",
      seat: "eli-1",
      to: "seatd-dev-composer",
    });
  });

  test("needs both names", () => {
    expect(reasonOf("rename", "eli-1")).toContain("to");
  });
});
