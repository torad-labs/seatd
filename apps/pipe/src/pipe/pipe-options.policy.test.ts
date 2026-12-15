import { describe, expect, test } from "bun:test";
import { pipeOptionsOf } from "./pipe-options.policy.ts";

/*
 * `seatd-pipe`'s command line as Claude Desktop builds it (32-pipe-seats.md): the launcher's own words from the
 * managed setting, then the Claude Code binary and its arguments, which belong to the program however they look.
 */

const CLAUDE = "/home/user/.config/Claude/claude-code/2.1.400/claude";
const CLAUDE_ARGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--name",
  "x",
];

test.each(["session", "off"])("take --agy-reads %s without consuming the command", (mode) => {
  expect(pipeOptionsOf(["--agy-reads", mode, CLAUDE, ...CLAUDE_ARGS])).toMatchObject({
    agyReads: mode,
    command: CLAUDE,
    args: CLAUDE_ARGS,
  });
});

describe("seatd-pipe's launcher options and program arguments", () => {
  test("take the launcher's words, then hand every word from the program on to it", () => {
    expect(pipeOptionsOf(["--program", "desktop", "--group", "desktop", CLAUDE, ...CLAUDE_ARGS])).toEqual({
      name: undefined,
      program: "desktop",
      group: "desktop",
      root: undefined,
      record: undefined,
      harnessMap: undefined,
      extraSettings: [],
      agyReads: undefined,
      command: CLAUDE,
      args: CLAUDE_ARGS,
    });
  });

  test("take --record when given, leaving it off by default", () => {
    expect(pipeOptionsOf(["--record", "/tmp/proto-captures", CLAUDE, ...CLAUDE_ARGS])).toEqual({
      name: undefined,
      program: undefined,
      group: undefined,
      root: undefined,
      record: "/tmp/proto-captures",
      harnessMap: undefined,
      extraSettings: [],
      agyReads: undefined,
      command: CLAUDE,
      args: CLAUDE_ARGS,
    });
  });

  test("reserve only the launcher's --events, not the child's flags", () => {
    expect(
      pipeOptionsOf(["--name", "demo", "--events", "/tmp/new", CLAUDE, "--events", "app"]),
    ).toMatchObject({
      events: "/tmp/new",
      command: CLAUDE,
      args: ["--events", "app"],
    });
  });

  test("end at `--`, so a program whose name looks like an option still runs", () => {
    expect(pipeOptionsOf(["--name", "desk", "--", "--program", "a"])).toMatchObject({
      name: "desk",
      program: undefined,
      record: undefined,
      command: "--program",
      args: ["a"],
    });
  });
});

describe("invalid seatd-pipe invocations", () => {
  test.each([
    ["no program", ["--program", "desktop"]],
    ["an option with no value", ["--name"]],
    ["--record with no value", ["--record"]],
    ["--events with no value", ["--events"]],
    ["two subscription directories", ["--events", "/one", "--events", "/two", CLAUDE]],
    ["--harness-map with no value", ["--harness-map"]],
    ["--extra-settings with no value", ["--extra-settings"]],
    ["unknown joined AGY read mode", ["--agy-reads=unknown", CLAUDE]],
    ["unknown separate AGY read mode", ["--agy-reads", "unknown", CLAUDE]],
    ["--agy-reads with no value", ["--agy-reads"]],
    ["an empty --record value", ["--record", "", CLAUDE]],
    ["an empty value", ["--group", "", CLAUDE]],
  ])("refuse %s", (_case, argv) => {
    expect(pipeOptionsOf(argv)).toBe("usage");
  });
});
