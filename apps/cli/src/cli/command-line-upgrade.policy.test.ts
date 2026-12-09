import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

/*
 * `seatd upgrade` from the command line: the latest release by default, or exactly one of --check, --to and
 * --rollback, since two modes together would leave one of them silently unused.
 */

describe("upgrade", () => {
  test("with no flag moves to the latest release", () => {
    expect(commandOf("upgrade")).toEqual({ name: "upgrade", mode: { kind: "latest" } });
  });

  test("--check, --rollback and --to each name their mode; --to takes the version with or without its v", () => {
    expect(commandOf("upgrade", "--check")).toEqual({ name: "upgrade", mode: { kind: "check" } });
    expect(commandOf("upgrade", "--rollback")).toEqual({ name: "upgrade", mode: { kind: "rollback" } });
    expect(commandOf("upgrade", "--to", "v0.2.0")).toEqual({
      name: "upgrade",
      mode: { kind: "to", version: "0.2.0" },
    });
    expect(commandOf("upgrade", "--to", "0.2.0-rc.1")).toEqual({
      name: "upgrade",
      mode: { kind: "to", version: "0.2.0-rc.1" },
    });
  });

  test("two modes together are refused", () => {
    expect(reasonOf("upgrade", "--check", "--rollback")).toContain("each used alone");
    expect(reasonOf("upgrade", "--to", "v0.2.0", "--check")).toContain("each used alone");
  });

  test("--to with something that is not a version is refused, naming it", () => {
    expect(reasonOf("upgrade", "--to", "latest")).toContain("not latest");
  });
});
