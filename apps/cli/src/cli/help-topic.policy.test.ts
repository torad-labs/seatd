import { describe, expect, test } from "bun:test";
import { parseInboxCommand } from "../inbox/inbox-command.policy.ts";
import { parseWorkspaceCommand } from "../workspace/workspace-command.policy.ts";
import { parse, reasonOf } from "./_command-line-fixtures.ts";

/*
 * help takes at most one topic and no options of its own, so a word it would ignore is refused as a
 * bad invocation, never answered with a page; and beside --help a command's own words are refused
 * only where the command would refuse them too.
 */

describe("seatd help <topic>", () => {
  test("names the summary, the global options page, or one command in either spelling", () => {
    expect(parse("help")).toMatchObject({ kind: "help", command: undefined });
    expect(parse("help", "options", "--json")).toMatchObject({
      kind: "help",
      command: "options",
      options: { isJson: true },
    });
    expect(parse("help", "read-screen")).toMatchObject({ kind: "help", command: "readScreen" });
    expect(parse("--json", "help", "readScreen")).toMatchObject({ kind: "help", command: "readScreen" });
  });

  test("refuses an option help does not take, and a word after the topic", () => {
    expect(parse("help", "read-screen", "--unrecognized", "--json")).toMatchObject({
      kind: "usage",
      options: { isJson: true },
      reason: "unknown option --unrecognized; help takes only a topic",
    });
    expect(reasonOf("help", "options", "extraneous")).toBe(
      "unexpected argument extraneous; help takes one topic",
    );
    expect(reasonOf("help", "status", "alpha")).toBe("unexpected argument alpha; help takes one topic");
    expect(reasonOf("help", "nonsense")).toBe("unknown command nonsense");
  });

  test("still reads the global options anywhere on the line", () => {
    expect(parse("help", "status", "--root", "/r", "--color", "never")).toMatchObject({
      kind: "help",
      command: "status",
      options: { root: "/r", color: "never" },
    });
  });
});

describe("seatd <command> --help", () => {
  test("refuses an option or an operand the command would never take", () => {
    expect(parse("read-screen", "--unrecognized", "--help")).toMatchObject({
      kind: "usage",
      command: "readScreen",
      reason: "unknown option --unrecognized",
    });
    expect(reasonOf("whoami", "extra", "--help")).toBe("unexpected argument extra");
  });

  test("lets be a line still being written: an operand or a value not typed yet", () => {
    expect(parse("status", "--help")).toMatchObject({ kind: "help", command: "status" });
    expect(parse("start", "b", "--provider", "claude", "-h")).toMatchObject({
      kind: "help",
      command: "start",
    });
    expect(parse("wait", "b", "--timeout", "--help")).toMatchObject({ kind: "help", command: "wait" });
  });
});

describe("seatd help workspace and help inbox", () => {
  test("refuse a word after the family's name", () => {
    expect(parseWorkspaceCommand(["help", "workspace", "junk", "--json"])).toMatchObject({
      ok: false,
      error: { reason: "unexpected argument junk; help takes one topic", isJson: true },
    });
    expect(parseInboxCommand(["help", "inbox", "--bogus"])).toMatchObject({
      ok: false,
      error: { reason: "unknown option --bogus; help takes only a topic" },
    });
  });

  test("still answer help, --help and the bare family name", () => {
    for (const argv of [["help", "workspace"], ["workspace", "--help"], ["workspace"]]) {
      expect(parseWorkspaceCommand(argv)).toMatchObject({ ok: true, value: { isHelp: true } });
    }
    expect(parseInboxCommand(["help", "inbox", "--json"])).toMatchObject({
      ok: true,
      value: { isHelp: true, isJson: true },
    });
  });
});
