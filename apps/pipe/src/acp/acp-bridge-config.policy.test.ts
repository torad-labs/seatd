import { expect, test } from "bun:test";
import { parseAcpBridgeConfig, parseCodexBridgeConfig } from "./acp-bridge-config.policy.ts";

test("a literal -- leaves all following operands untouched, including fake launch and bridge flags", () => {
  const args = [
    "--model=claude-antigravity--gem-4-neon",
    "--resume=sess-1",
    "--",
    "-p",
    "--stands-in-for=/x",
    "--agy-mcp-share=/tmp/x.json",
    "--peer-socket=on",
  ];
  const parsed = parseAcpBridgeConfig(args);
  expect(parsed).toEqual({
    prefix: "claude-antigravity--",
    binary: "agy",
    isLaunched: false,
    peerSocket: undefined,
    unsettled: [],
    restArgv: args,
  });
});

test("only translator arguments before the stand-in may configure the bridge", () => {
  const operands = [
    "--stands-in-for=/usr/bin/claude",
    "--model=claude-other--2.5",
    "--extra-settings=/tmp/after-boundary.json",
    "--peer-socket=on",
    "--agy-bin=/tmp/evil",
  ];
  const parsed = parseAcpBridgeConfig(
    [
      "--extra-settings",
      "~/.splice/state/desktop-hooks.json",
      "--model=x",
      "--agy-prefix=claude-other--",
      "--agy-bin=~/bin/agy",
      "--agy-own-mcp-config=~/g.json",
      "--extra-settings=/etc/more-hooks.json",
      "--extra-settings=",
      "--agy-mcp-share",
      "~/.config/seatd/agy-mcp-share.json",
      ...operands,
    ],
    "/home/operator",
  );
  expect(parsed).toEqual({
    prefix: "claude-other--",
    binary: "/home/operator/bin/agy",
    isLaunched: true,
    peerSocket: undefined,
    unsettled: [],
    restArgv: ["--model=x", ...operands],
  });
});

test("Codex accepts custom binary and prefix overrides only before the operand boundary", () => {
  const parsed = parseCodexBridgeConfig(
    [
      "--codex-prefix=claude-custom-oai--",
      "--codex-bin=~/bin/codex-wrapper",
      "--model=claude-custom-oai--o4",
      "--extra-settings=/x.json",
      "--",
      "--codex-bin=/tmp/evil",
    ],
    "/home/operator",
  );
  expect(parsed).toEqual({
    prefix: "claude-custom-oai--",
    binary: "/home/operator/bin/codex-wrapper",
    restArgv: ["--model=claude-custom-oai--o4", "--extra-settings=/x.json", "--", "--codex-bin=/tmp/evil"],
  });
});

test("a bare bridge flag takes neither a stand-in nor a missing value", () => {
  expect(parseAcpBridgeConfig(["--extra-settings"]).restArgv).toEqual([]);
  const parsed = parseAcpBridgeConfig(["--agy-bin", "--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
  expect(parsed.binary).toBe("agy");
  expect(parsed.isLaunched).toBe(true);
  expect(parsed.restArgv).toEqual(["--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
});

/** What Desktop gave `claude`, after the translator's own flags: passed on as given, whatever the launcher said. */
const CLAUDE_ARGS = ["--stands-in-for", "claude", "--resume", "session-a"];

const UNUSABLE_FLAGS = [
  {
    label: "two conversations it succeeds",
    flags: ["--agy-launcher=4141.9000001", "--agy-succeeds=session-a", "--agy-succeeds=session-b"],
    rest: CLAUDE_ARGS,
    unsettled: ["--agy-succeeds"],
  },
  {
    label: "the conversation it succeeds bare, before the program it stands in for",
    flags: ["--agy-launcher=4141.9000001", "--agy-succeeds"],
    rest: CLAUDE_ARGS,
    unsettled: ["--agy-succeeds"],
  },
  {
    label: "the conversation it succeeds bare, as its last argument",
    flags: ["--agy-launcher=4141.9000001", "--agy-succeeds"],
    rest: [],
    unsettled: ["--agy-succeeds"],
  },
  {
    label: "itself bare, before the stood-in program's arguments",
    flags: ["--agy-launcher"],
    rest: ["--", "--resume", "session-a"],
    unsettled: ["--agy-launcher"],
  },
] as const;

test("a launcher that gives a flag twice or bare is read as having said it in no usable way, never as not having said it", () => {
  for (const { label, flags, rest, unsettled } of UNUSABLE_FLAGS) {
    const config = parseAcpBridgeConfig([...flags, ...rest]);
    expect(config.succeeds, label).toBeUndefined();
    expect(config.unsettled, label).toEqual(unsettled);
    expect(config.restArgv, label).toEqual(rest);
  }
});

test("a launcher that gives each of its flags once, in words that can be read, leaves nothing unsettled", () => {
  const config = parseAcpBridgeConfig(["--agy-launcher=4141.9000001", "--agy-succeeds=session-a"]);
  expect(config.launcher).toEqual({ pid: 4141, start: "9000001" });
  expect(config.succeeds).toBe("session-a");
  expect(config.unsettled).toEqual([]);
  expect(parseAcpBridgeConfig([]).unsettled).toEqual([]);
});

test("AGY is spoken to one way, and a launcher that names another is told so", () => {
  expect(parseAcpBridgeConfig(["--agy-wire=interactive", "--model=x"]).restArgv).toEqual(["--model=x"]);
  for (const wire of ["record", "desktop", "direct"]) {
    expect(() => parseAcpBridgeConfig([`--agy-wire=${wire}`])).toThrow("Leave --agy-wire out");
  }
  // Past the boundary the words belong to the program this bridge stands in for, never to the bridge.
  expect(parseAcpBridgeConfig(["--stands-in-for=x", "--agy-wire=record"]).isLaunched).toBe(true);
});
