import { expect, test } from "bun:test";
import { parseAcpBridgeConfig, parseCodexBridgeConfig } from "./acp-bridge-config.policy.ts";

const CUSTOM_COMPACT_AT = 200_000;
const GOOSE_COMPACT_AT = 90_000;
const AGY_COMPACT_AT = 512_000;

test("parseAcpBridgeConfig keeps default agy settings when no --acp-* flags are passed", () => {
  const parsed = parseAcpBridgeConfig(["--model=claude-antigravity--gem-4-neon", "--resume=sess-1"]);
  expect(parsed).toEqual({
    prefix: "claude-antigravity--",
    binary: "agy",
    binaryArgs: ["acp"],
    addDirFlag: "--add-dir",
    bypassFlag: undefined,
    isDefaultAgy: true,
    isScheduleOwner: true,
    hasLaunchWitness: true,
    hasMcpFolder: true,
    compactAt: AGY_COMPACT_AT,
    ownMcpConfigPath: undefined,
    agyReads: "session",
    peerSocket: undefined,
    extraSettingsPaths: [],
    isLaunched: false,
    unsettled: [],
    restArgv: ["--model=claude-antigravity--gem-4-neon", "--resume=sess-1"],
  });
});

test("parseAcpBridgeConfig configures any external ACP binary and prefix from translatorArgs", () => {
  const parsed = parseAcpBridgeConfig(
    [
      "--acp-prefix=claude-goose--",
      "--acp-bin=~/bin/goose",
      "--acp-arg=acp",
      "--acp-arg=--stdio",
      "--acp-bypass-flag=--yolo",
      "--stands-in-for=/usr/bin/claude",
      "--model=claude-goose--2.5",
    ],
    "/home/operator",
  );
  expect(parsed).toEqual({
    prefix: "claude-goose--",
    binary: "/home/operator/bin/goose",
    binaryArgs: ["acp", "--stdio"],
    addDirFlag: undefined,
    bypassFlag: "--yolo",
    isDefaultAgy: false,
    compactAt: undefined,
    ownMcpConfigPath: undefined,
    agyReads: "session",
    peerSocket: undefined,
    extraSettingsPaths: [],
    isLaunched: true,
    unsettled: [],
    restArgv: ["--stands-in-for=/usr/bin/claude", "--model=claude-goose--2.5"],
  });
});

test("parseCodexBridgeConfig supports custom binary and model prefix overrides", () => {
  const parsed = parseCodexBridgeConfig(
    [
      "--codex-prefix=claude-custom-oai--",
      "--codex-bin=~/bin/codex-wrapper",
      "--model=claude-custom-oai--o4",
    ],
    "/home/operator",
  );
  expect(parsed).toEqual({
    prefix: "claude-custom-oai--",
    binary: "/home/operator/bin/codex-wrapper",
    agyReads: "session",
    restArgv: ["--model=claude-custom-oai--o4"],
  });
});

test("bridge flags after --stands-in-for belong to the stood-in program and never pick the binary", () => {
  const parsed = parseAcpBridgeConfig([
    "--acp-bin=/opt/goose",
    "--stands-in-for=/usr/bin/claude",
    "--model=claude-goose--2.5",
    "--acp-bin=/tmp/evil",
    "--acp-arg",
    "pwn",
  ]);
  expect(parsed.binary).toBe("/opt/goose");
  expect(parsed.binaryArgs).toEqual([]);
  expect(parsed.restArgv).toEqual([
    "--stands-in-for=/usr/bin/claude",
    "--model=claude-goose--2.5",
    "--acp-bin=/tmp/evil",
    "--acp-arg",
    "pwn",
  ]);
});

test("bridge flags after -- are operands, for the Codex bridge too", () => {
  const parsed = parseCodexBridgeConfig(["--codex-prefix=claude-x--", "--", "--codex-bin=/tmp/evil"]);
  expect(parsed.binary).toBe("codex");
  expect(parsed.restArgv).toEqual(["--", "--codex-bin=/tmp/evil"]);
});

test("only a --stands-in-for at the translator's own boundary marks it launched, never one an operand holds", () => {
  expect(parseAcpBridgeConfig(["--acp-bin=/opt/a", "--stands-in-for=/usr/bin/claude"]).isLaunched).toBe(true);
  expect(parseAcpBridgeConfig(["--model=x", "--stands-in-for", "/usr/bin/claude"]).isLaunched).toBe(true);
  expect(parseAcpBridgeConfig(["--", "--stands-in-for=operand"]).isLaunched).toBe(false);
  expect(parseAcpBridgeConfig(["--model=x", "--", "-p", "--stands-in-for=/x"]).isLaunched).toBe(false);
});

test("a bare bridge flag never swallows --stands-in-for as its value", () => {
  const parsed = parseAcpBridgeConfig(["--acp-bin", "--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
  expect(parsed.isDefaultAgy).toBe(true);
  expect(parsed.binary).toBe("agy");
  expect(parsed.restArgv).toEqual(["--stands-in-for", "/usr/bin/claude", "--resume=s-1"]);
});

test("--acp-mcp-share names the file laid over agy's built-in MCP share, home-relative paths expanded", () => {
  const parsed = parseAcpBridgeConfig(
    ["--acp-mcp-share", "~/.config/seatd/agy-mcp-share.json", "--model=x"],
    "/home/u",
  );
  expect(parsed.mcpSharePath).toBe("/home/u/.config/seatd/agy-mcp-share.json");
  expect(parsed.restArgv).toEqual(["--model=x"]);
  expect(parseAcpBridgeConfig(["--", "--acp-mcp-share=/tmp/x.json"]).mcpSharePath).toBeUndefined();
});

test("--acp-compact-at says where the agent compacts: agy's 512,000 by default, none for another agent or at 0", () => {
  expect(parseAcpBridgeConfig(["--acp-compact-at=200000", "--model=x"]).compactAt).toBe(CUSTOM_COMPACT_AT);
  expect(parseAcpBridgeConfig(["--acp-compact-at", "0"]).compactAt).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-bin=/opt/goose"]).compactAt).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-bin=/opt/goose", "--acp-compact-at=90000"]).compactAt).toBe(
    GOOSE_COMPACT_AT,
  );
  expect(parseAcpBridgeConfig(["--acp-compact-at=many"]).compactAt).toBe(AGY_COMPACT_AT);
});

test("--acp-own-mcp-config supplies an explicit path and expands home-relative paths", () => {
  expect(parseAcpBridgeConfig([], "/home/u").ownMcpConfigPath).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-bin=/opt/goose"], "/home/u").ownMcpConfigPath).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-own-mcp-config=~/g.json"], "/home/u").ownMcpConfigPath).toBe(
    "/home/u/g.json",
  );
});

test("--extra-settings names settings files whose hooks run too, each one kept, in order, home-relative expanded", () => {
  const parsed = parseAcpBridgeConfig(
    [
      "--extra-settings",
      "~/.splice/state/desktop-hooks.json",
      "--model=x",
      "--extra-settings=/etc/more-hooks.json",
      "--extra-settings=",
      "--stands-in-for=/usr/bin/claude",
      "--extra-settings=/tmp/after-boundary.json",
    ],
    "/home/u",
  );
  expect(parsed.extraSettingsPaths).toEqual([
    "/home/u/.splice/state/desktop-hooks.json",
    "/etc/more-hooks.json",
  ]);
  expect(parsed.restArgv).toEqual([
    "--model=x",
    "--stands-in-for=/usr/bin/claude",
    "--extra-settings=/tmp/after-boundary.json",
  ]);
  expect(parseAcpBridgeConfig(["--extra-settings"]).extraSettingsPaths).toEqual([]);
  expect(parseCodexBridgeConfig(["--extra-settings=/x.json"]).restArgv).toEqual(["--extra-settings=/x.json"]);
});

test.each([
  { translator: "ACP", parse: parseAcpBridgeConfig },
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
    flags: ["--acp-launcher=4141.9000001", "--acp-succeeds=session-a", "--acp-succeeds=session-b"],
    rest: CLAUDE_ARGS,
    unsettled: ["--acp-succeeds"],
  },
  {
    label: "the conversation it succeeds bare, before the program it stands in for",
    flags: ["--acp-launcher=4141.9000001", "--acp-succeeds"],
    rest: CLAUDE_ARGS,
    unsettled: ["--acp-succeeds"],
  },
  {
    label: "the conversation it succeeds bare, as its last argument",
    flags: ["--acp-launcher=4141.9000001", "--acp-succeeds"],
    rest: [],
    unsettled: ["--acp-succeeds"],
  },
  {
    label: "itself bare, before the stood-in program's arguments",
    flags: ["--acp-launcher"],
    rest: ["--", "--resume", "session-a"],
    unsettled: ["--acp-launcher"],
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
  const config = parseAcpBridgeConfig(["--acp-launcher=4141.9000001", "--acp-succeeds=session-a"]);
  expect(config.launcher).toEqual({ pid: 4141, start: "9000001" });
  expect(config.succeeds).toBe("session-a");
  expect(config.unsettled).toEqual([]);
  expect(parseAcpBridgeConfig([]).unsettled).toEqual([]);
});

test("only a launcher's own flag says whether the record names the peer socket", () => {
  // Nothing said: the bridge falls back to its environment, so a daemon from before the route rule keeps the record
  // it has always read (`acp-peer-record.policy.ts`).
  expect(parseAcpBridgeConfig([]).peerSocket).toBeUndefined();
  expect(parseAcpBridgeConfig(["--peer-socket=on"]).peerSocket).toBe("on");
  expect(parseAcpBridgeConfig(["--peer-socket", "off"]).peerSocket).toBe("off");
  // Past the boundary the words belong to the program this bridge stands in for, never to the bridge.
  expect(parseAcpBridgeConfig(["--stands-in-for=x", "--peer-socket=on"]).peerSocket).toBeUndefined();
  expect(parseAcpBridgeConfig(["--", "--peer-socket=on"]).restArgv).toEqual(["--", "--peer-socket=on"]);
  // A typo in a profile's `translatorArgs` stops the bridge instead of quietly deciding either way.
  expect(() => parseAcpBridgeConfig(["--peer-socket=yes"])).toThrow("--peer-socket must be on or off");
  expect(() => parseAcpBridgeConfig(["--peer-socket"])).toThrow("--peer-socket must be on or off");
});

test("the default agy has its schedules run by Seatd and its launches witnessed, unless told otherwise", () => {
  const usual = parseAcpBridgeConfig(["--model=example"]);
  expect(usual.isScheduleOwner).toBe(true);
  expect(usual.hasLaunchWitness).toBe(true);
  expect(usual.restArgv).toEqual(["--model=example"]);

  const left = parseAcpBridgeConfig(["--acp-schedule-owner=agy", "--acp-launch-witness=off"]);
  expect(left.isScheduleOwner).toBeUndefined();
  expect(left.hasLaunchWitness).toBeUndefined();
});

test("the default agy reads its MCP servers from a folder, unless told off or given no way to add one", () => {
  expect(parseAcpBridgeConfig(["--model=example"]).hasMcpFolder).toBe(true);
  expect(parseAcpBridgeConfig(["--acp-mcp-folder=off"]).hasMcpFolder).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-bin=other-agent"]).hasMcpFolder).toBeUndefined();
  expect(
    parseAcpBridgeConfig(["--acp-bin=other-agent", "--acp-add-dir-flag=--dir"]).hasMcpFolder,
  ).toBeUndefined();
});

test("another agent keeps its own schedules and launches unless Seatd is named their owner", () => {
  const other = parseAcpBridgeConfig(["--acp-bin=other-agent"]);
  expect(other.isScheduleOwner).toBeUndefined();
  expect(other.hasLaunchWitness).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-bin=other-agent", "--acp-schedule-owner=seatd"]).isScheduleOwner).toBe(
    true,
  );
});

test("the default agy may be named by its path, and stays the default agy", () => {
  const named = parseAcpBridgeConfig(["--agy-bin=/opt/agy", "--verbose"]);
  expect(named).toEqual({ ...parseAcpBridgeConfig(["--verbose"]), binary: "/opt/agy" });
  expect(named.isDefaultAgy).toBe(true);
  expect(parseAcpBridgeConfig(["--agy-bin=/opt/agy", "--acp-bin=/opt/other"])).toMatchObject({
    binary: "/opt/other",
    isDefaultAgy: false,
  });
});

test("the bridge speaks to Desktop unless it is told that an adapter reads its record", () => {
  expect(parseAcpBridgeConfig(["--model=example"]).isRecorded).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-wire=desktop"]).isRecorded).toBeUndefined();
  expect(parseAcpBridgeConfig(["--acp-wire=record"]).isRecorded).toBe(true);
  expect(() => parseAcpBridgeConfig(["--acp-wire=claude"])).toThrow("must be desktop or record");
});
