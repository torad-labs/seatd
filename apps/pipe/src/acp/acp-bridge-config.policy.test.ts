import { expect, test } from "bun:test";
import { parseAcpBridgeConfig, parseCodexBridgeConfig } from "./acp-bridge-config.policy.ts";

const CUSTOM_COMPACT_AT = 200_000;
const AGY_COMPACT_AT = 512_000;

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
    isScheduleOwner: true,
    compactAt: AGY_COMPACT_AT,
    ownMcpConfigPath: undefined,
    agyReads: "session",
    peerSocket: undefined,
    extraSettingsPaths: [],
    isLaunched: false,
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
    isScheduleOwner: true,
    compactAt: AGY_COMPACT_AT,
    ownMcpConfigPath: "/home/operator/g.json",
    mcpSharePath: "/home/operator/.config/seatd/agy-mcp-share.json",
    agyReads: "session",
    peerSocket: undefined,
    extraSettingsPaths: ["/home/operator/.splice/state/desktop-hooks.json", "/etc/more-hooks.json"],
    isLaunched: true,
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
    agyReads: "session",
    restArgv: ["--model=claude-custom-oai--o4", "--extra-settings=/x.json", "--", "--codex-bin=/tmp/evil"],
  });
});

test("a bare bridge flag takes neither a stand-in nor a missing value", () => {
  expect(parseAcpBridgeConfig(["--extra-settings"]).extraSettingsPaths).toEqual([]);
  const parsed = parseAcpBridgeConfig(["--agy-bin", "--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
  expect(parsed.binary).toBe("agy");
  expect(parsed.isLaunched).toBe(true);
  expect(parsed.restArgv).toEqual(["--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
});

test("--agy-compact-at says where agy compacts: 512,000 by default, never at 0", () => {
  expect(parseAcpBridgeConfig(["--agy-compact-at=200000", "--model=x"]).compactAt).toBe(CUSTOM_COMPACT_AT);
  expect(parseAcpBridgeConfig(["--agy-compact-at", "0"]).compactAt).toBeUndefined();
  expect(parseAcpBridgeConfig(["--agy-compact-at=many"]).compactAt).toBe(AGY_COMPACT_AT);
});

test.each([
  { translator: "agy", parse: parseAcpBridgeConfig },
  { translator: "Codex", parse: parseCodexBridgeConfig },
])("the $translator translator keeps agy reads in its own arguments", ({ parse }) => {
  expect(parse([]).agyReads).toBe("session");
  expect(parse(["--agy-reads=off"]).agyReads).toBe("off");
  expect(parse(["--agy-reads", "off"]).agyReads).toBe("off");
  expect(parse(["--agy-reads=session"]).agyReads).toBe("session");
  expect(parse(["--", "--agy-reads=off"]).restArgv).toEqual(["--", "--agy-reads=off"]);
  expect(parse(["--stands-in-for=x", "--agy-reads=off"]).agyReads).toBe("session");
  expect(() => parse(["--agy-reads=all"])).toThrow("--agy-reads must be session or off");
  expect(() => parse(["--agy-reads", "--"])).toThrow("--agy-reads must be session or off");
});

/** What Desktop gave `claude`, after the translator's own flags: passed on as given, whatever the launcher said. */
const CLAUDE_ARGS = ["--stands-in-for", "claude", "--resume", "session-a"];

test.each([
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
])(
  "a launcher that gives $label is read as having said it in no usable way, never as not having said it",
  ({ flags, rest, unsettled }) => {
    const config = parseAcpBridgeConfig([...flags, ...rest]);
    expect(config.succeeds).toBeUndefined();
    expect(config.unsettled).toEqual(unsettled);
    expect(config.restArgv).toEqual(rest);
  },
);

test("a launcher that gives each of its flags once, in words that can be read, leaves nothing unsettled", () => {
  const config = parseAcpBridgeConfig(["--agy-launcher=4141.9000001", "--agy-succeeds=session-a"]);
  expect(config.launcher).toEqual({ pid: 4141, start: "9000001" });
  expect(config.succeeds).toBe("session-a");
  expect(config.unsettled).toEqual([]);
  expect(parseAcpBridgeConfig([]).unsettled).toEqual([]);
});

test("only a launcher's own flag says whether the record names the peer socket", () => {
  // Nothing said: the bridge falls back to its environment, so a daemon from before the route rule keeps the record
  // it has always read (`acp-peer-record.policy.ts`).
  expect(parseAcpBridgeConfig(["--peer-socket=on"]).peerSocket).toBe("on");
  expect(parseAcpBridgeConfig(["--peer-socket", "off"]).peerSocket).toBe("off");
  // Past the boundary the words belong to the program this bridge stands in for, never to the bridge.
  expect(parseAcpBridgeConfig(["--stands-in-for=x", "--peer-socket=on"]).peerSocket).toBeUndefined();
  // A typo in a profile's `translatorArgs` stops the bridge instead of quietly deciding either way.
  expect(() => parseAcpBridgeConfig(["--peer-socket=yes"])).toThrow("--peer-socket must be on or off");
  expect(() => parseAcpBridgeConfig(["--peer-socket"])).toThrow("--peer-socket must be on or off");
});

test("Seatd runs agy's schedules, unless told to leave them to agy", () => {
  expect(parseAcpBridgeConfig(["--model=example"]).isScheduleOwner).toBe(true);
  expect(parseAcpBridgeConfig(["--agy-schedule-owner=agy"]).isScheduleOwner).toBeUndefined();
});

test("the bridge speaks to Desktop unless it is told that an adapter reads its record", () => {
  expect(parseAcpBridgeConfig(["--model=example"]).isRecorded).toBeUndefined();
  expect(parseAcpBridgeConfig(["--agy-wire=desktop"]).isRecorded).toBeUndefined();
  expect(parseAcpBridgeConfig(["--agy-wire=record"]).isRecorded).toBe(true);
  expect(() => parseAcpBridgeConfig(["--agy-wire=claude"])).toThrow("must be desktop or record");
});
