import { expect, test } from "bun:test";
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
  expect(pipeOptionsOf([...managed, "--scoped", "--", "cat"])).toMatchObject({ isScoped: true });
  expect(pipeOptionsOf(["--scoped", "--", "cat"])).toBe("usage");
  expect(pipeOptionsOf(["--record-program", "--", "cat"])).toBe("usage");
});

test("a launcher's program, group and recording flags end at the command", () => {
  const launch = {
    name: undefined,
    program: undefined,
    group: undefined,
    root: undefined,
    record: undefined,
    harnessMap: undefined,
    extraSettings: [],
    command: CLAUDE,
    args: CLAUDE_ARGS,
  };
  expect(pipeOptionsOf(["--name", "desk", "--", "--program", "a"])).toEqual({
    ...launch,
    name: "desk",
    command: "--program",
    args: ["a"],
  });
  expect(pipeOptionsOf(["--program", "desktop", "--group", "desktop", CLAUDE, ...CLAUDE_ARGS])).toEqual({
    ...launch,
    program: "desktop",
    group: "desktop",
  });
  expect(pipeOptionsOf(["--record", "/tmp/proto-captures", CLAUDE, ...CLAUDE_ARGS])).toEqual({
    ...launch,
    record: "/tmp/proto-captures",
  });
});
test("kind, ephemeral and repeated tags classify the seat only before the command", () => {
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

  const child = pipeOptionsOf(["--name", "desk", CLAUDE, "--kind", "bogus", "--ephemeral"]);
  expect(child).toMatchObject({
    name: "desk",
    command: CLAUDE,
    args: ["--kind", "bogus", "--ephemeral"],
  });
  expect(typeof child === "object" && "kind" in child).toBe(false);
  expect(pipeOptionsOf(["--kind"])).toBe("usage");
  expect(pipeOptionsOf(["--kind", "batch", CLAUDE])).toBe("usage");
});

test("only valid tags within count and serialized byte limits survive after overrides", () => {
  const parsed = pipeOptionsOf([
    "--tag",
    `k=${"😀".repeat(OVER_EMOJI_OVERRIDE)}`,
    "--tag",
    "k=short",
    CLAUDE,
  ]);
  expect(parsed).toMatchObject({ tags: { k: "short" }, command: CLAUDE });
  for (const [name, argv] of [
    ["missing tag", ["--tag"]],
    ...["run", "run=", "bad key=1"].map((entry) => [entry, ["--tag", entry, CLAUDE]] as const),
    [
      "too many --tag entries",
      [...Array.from({ length: TOO_MANY_TAGS }, (_, i) => ["--tag", `k${i}=v`]).flat(), CLAUDE],
    ],
    ["--tag exceeding serialized UTF-8 byte cap", ["--tag", `k=${"😀".repeat(OVER_EMOJI_BYTES)}`, CLAUDE]],
    ["--tag exceeding JSON-escaped byte cap", ["--tag", `k=${'"'.repeat(OVER_ESCAPE_BYTES)}`, CLAUDE]],
  ] as const) {
    expect(pipeOptionsOf(argv), name).toBe("usage");
  }
});

test("every option takes its own nonempty value, so none can swallow the command", () => {
  const argv = [
    ["--name", "desk"],
    ["--program", "desktop"],
    ["--group", "workers"],
    ["--root", "/run/seatd"],
    ["--record", "/tmp/captures"],
    ["--events", "/tmp/events"],
    ["--harness-map", "/tmp/map"],
    ["--extra-settings", "/tmp/a"],
    ["--extra-settings", "/tmp/b"],
  ].flat();
  expect(pipeOptionsOf([...argv, CLAUDE, ...CLAUDE_ARGS])).toEqual({
    name: "desk",
    program: "desktop",
    group: "workers",
    root: "/run/seatd",
    record: "/tmp/captures",
    events: "/tmp/events",
    harnessMap: "/tmp/map",
    extraSettings: ["/tmp/a", "/tmp/b"],
    command: CLAUDE,
    args: CLAUDE_ARGS,
  });
  // Every proper prefix either ends inside an option or lacks a program.
  for (const at of argv.keys()) {
    const prefix = argv.slice(0, at + 1);
    expect(pipeOptionsOf(prefix), prefix.join(" ")).toBe("usage");
    expect(pipeOptionsOf([...prefix, "", CLAUDE]), `an empty word after ${prefix.join(" ")}`).toBe("usage");
  }
});

test("each launcher has one named subscription directory, independent of the child's own flag", () => {
  for (const [flag, option] of [
    ["--events", "events"],
    ["--stream-v2", "streamV2"],
  ] as const) {
    expect(pipeOptionsOf(["--name", "demo", flag, "/tmp/new", CLAUDE, flag, "app"]), flag).toMatchObject({
      [option]: "/tmp/new",
      command: CLAUDE,
      args: [flag, "app"],
    });
    expect(pipeOptionsOf([flag, "", CLAUDE]), flag).toBe("usage");
  }
  for (const [name, argv] of [
    ["v1 then v2", ["--events", "/one", "--stream-v2", "/two", CLAUDE]],
    ["v2 then v1", ["--stream-v2", "/one", "--events", "/two", CLAUDE]],
    ["duplicate v2", ["--stream-v2", "/one", "--stream-v2", "/two", CLAUDE]],
    ["two subscription directories", ["--events", "/one", "--events", "/two", CLAUDE]],
  ] as const) {
    expect(pipeOptionsOf(argv), name).toBe("usage");
  }
});
