import { describe, expect, test } from "bun:test";
import { parse, reasonOf } from "./_command-line-fixtures.ts";

describe("seatd <command> --help", () => {
  test("tolerates an unfinished line but never an impossible operand", () => {
    expect(reasonOf("whoami", "extra", "--help")).toBe("unexpected argument extra");
    const status = parse("status", "--help", "--root", "/r", "--color", "never");
    expect(status).toMatchObject({
      kind: "help",
      command: "status",
      options: { root: "/r", color: "never" },
    });
    expect(parse("help", "status", "--root=/r", "--no-color")).toEqual(status);
    expect(parse("start", "b", "--provider", "claude", "-h")).toMatchObject({
      kind: "help",
      command: "start",
    });
    expect(parse("wait", "b", "--timeout", "--help")).toMatchObject({ kind: "help", command: "wait" });
  });
});
