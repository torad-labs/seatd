import { describe, expect, test } from "bun:test";
import { pipeOptionsOf } from "./pipe-options.policy.ts";

/*
 * `seatd-pipe`'s command line as Claude Desktop builds it (32-pipe-seats.md): the launcher's own words from the
 * managed setting, then the Claude Code binary and its arguments, which belong to the program however they look.
 */

const TOO_MANY_TAGS = 17;
const OVER_EMOJI_OVERRIDE = 70;
const OVER_EMOJI_BYTES = 65;
const OVER_ESCAPE_BYTES = 125;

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

test("only a managed launch records its program", () => {
  const managed = ["--managed-v2", "/tmp/run", "--name", "writer", "--root", "/tmp"];
  expect(pipeOptionsOf([...managed, "--record-program", "--", "cat"])).toMatchObject({
    isProgramRecorded: true,
    command: "cat",
  });
  expect(pipeOptionsOf(["--record-program", "--", "cat"])).toBe("usage");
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

test("value options cannot consume the command through a missing or empty argument", () => {
  const argv = [
    "--name",
    "desk",
    "--program",
    "desktop",
    "--group",
    "workers",
    "--root",
    "/run/seatd",
    "--record",
    "/tmp/captures",
    "--harness-map",
    "/tmp/map",
    "--extra-settings",
    "/tmp/a",
    "--extra-settings",
    "/tmp/b",
    "--agy-reads",
    "off",
  ];
  expect(pipeOptionsOf([...argv, CLAUDE, ...CLAUDE_ARGS])).toEqual({
    name: "desk",
    program: "desktop",
    group: "workers",
    root: "/run/seatd",
    record: "/tmp/captures",
    harnessMap: "/tmp/map",
    extraSettings: ["/tmp/a", "/tmp/b"],
    agyReads: "off",
    command: CLAUDE,
    args: CLAUDE_ARGS,
  });
  // Every proper prefix either ends inside an option or lacks a program.
  for (const at of argv.keys()) {
    const prefix = argv.slice(0, at + 1);
    expect(pipeOptionsOf(prefix), prefix.join(" ")).toBe("usage");
    expect(pipeOptionsOf([...prefix, "", CLAUDE]), `empty word after ${prefix.join(" ")}`).toBe("usage");
  }
});

test("joined and separate agy read modes agree and reject unknown values", () => {
  const launch = [CLAUDE, ...CLAUDE_ARGS];
  expect(pipeOptionsOf(["--agy-reads", "session", ...launch])).toMatchObject({
    agyReads: "session",
    command: CLAUDE,
    args: CLAUDE_ARGS,
  });
  expect(pipeOptionsOf(["--agy-reads=session", ...launch])).toEqual(
    pipeOptionsOf(["--agy-reads", "session", ...launch]),
  );
  expect(pipeOptionsOf(["--agy-reads=unknown", CLAUDE])).toBe("usage");
  expect(pipeOptionsOf(["--agy-reads", "unknown", CLAUDE])).toBe("usage");
});

describe("seatd-pipe classification options", () => {
  test("parse --kind, --ephemeral, and repeatable --tag before the command", () => {
    const parsed = pipeOptionsOf([
      "--name",
      "worker-1",
      "--kind",
      "worker",
      "--ephemeral",
      "--tag",
      "run=r-1",
      "--tag",
      "note=a=b",
      "--tag",
      "run=r-2",
      "--",
      CLAUDE,
      "--kind",
      "interactive",
    ]);
    expect(parsed).toMatchObject({
      name: "worker-1",
      kind: "worker",
      isEphemeral: true,
      tags: { run: "r-2", note: "a=b" },
      command: CLAUDE,
      args: ["--kind", "interactive"],
    });
  });

  test("leave classification flags after the command untouched", () => {
    const parsed = pipeOptionsOf(["--name", "desk", CLAUDE, "--kind", "bogus", "--ephemeral"]);
    expect(parsed).toMatchObject({
      name: "desk",
      command: CLAUDE,
      args: ["--kind", "bogus", "--ephemeral"],
    });
    expect(typeof parsed === "object" && "kind" in parsed).toBe(false);
  });

  test("allow a later --tag override to bring the final tag map within the byte cap", () => {
    const parsed = pipeOptionsOf([
      "--tag",
      `k=${"😀".repeat(OVER_EMOJI_OVERRIDE)}`,
      "--tag",
      "k=short",
      CLAUDE,
    ]);
    expect(parsed).toMatchObject({ tags: { k: "short" }, command: CLAUDE });
  });
});

describe("invalid seatd-pipe invocations", () => {
  test.each([
    ["--events with no value", ["--events"]],
    ["v1 then v2", ["--events", "/one", "--stream-v2", "/two", CLAUDE]],
    ["v2 then v1", ["--stream-v2", "/one", "--events", "/two", CLAUDE]],
    ["duplicate v2", ["--stream-v2", "/one", "--stream-v2", "/two", CLAUDE]],
    ["two subscription directories", ["--events", "/one", "--events", "/two", CLAUDE]],
    ["--kind with no value", ["--kind"]],
    ["invalid --kind", ["--kind", "batch", CLAUDE]],
    ["--tag with no value", ["--tag"]],
    ["--tag missing equals", ["--tag", "run", CLAUDE]],
    ["--tag empty value", ["--tag", "run=", CLAUDE]],
    ["--tag invalid key", ["--tag", "bad key=1", CLAUDE]],
    [
      "too many --tag entries",
      [...Array.from({ length: TOO_MANY_TAGS }, (_, i) => ["--tag", `k${i}=v`]).flat(), CLAUDE],
    ],
    ["--tag exceeding serialized UTF-8 byte cap", ["--tag", `k=${"😀".repeat(OVER_EMOJI_BYTES)}`, CLAUDE]],
    ["--tag exceeding JSON-escaped byte cap", ["--tag", `k=${'"'.repeat(OVER_ESCAPE_BYTES)}`, CLAUDE]],
  ])("refuse %s", (_case, argv) => {
    expect(pipeOptionsOf(argv)).toBe("usage");
  });
});
