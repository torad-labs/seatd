import { describe, expect, test } from "bun:test";
import {
  type PipeReportArguments,
  type PipeSpawnArguments,
  parsePipeReport,
  parsePipeSpawn,
  pipeReportArgumentsOf,
  pipeSpawnArgumentsOf,
} from "./verb-pipe-seat.ts";
import { readPipeSpawnResult } from "./verb-pipe-seat-results.ts";

/*
 * `pipeSpawn` and `pipeReport` on the wire (32-pipe-seats.md): what a launcher sends reads back as it was meant,
 * and what the daemon cannot run from is refused before it reaches a seat.
 */

const LAUNCH: PipeSpawnArguments = {
  seat: "seatd-dev-desktop",
  provider: "/home/user/.config/Claude/claude-code/claude",
  workDir: "/home/user/project",
  extraArgs: ["--output-format", "stream-json", "--input-format", "stream-json", "--verbose"],
  adopt: undefined,
  group: "desktop",
  hostSession: undefined,
};
/** Claude Desktop's id for the Code session that started the launcher, as its record's file is named. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
/** The seat token a running process carries, as the daemon minted it: 64 lowercase hex digits. */
const KEPT_TOKEN = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
/** One hex digit short of a seat token. */
const SHORT_TOKEN = KEPT_TOKEN.slice(1);

describe("pipeSpawn", () => {
  test("reads back the launch its sender built, arguments verbatim", () => {
    expect(parsePipeSpawn(pipeSpawnArgumentsOf(LAUNCH))).toEqual({ ok: true, value: LAUNCH });
  });

  test("reads back an adoption of a running process, its scope, its token and its replacement generation", () => {
    const adoption: PipeSpawnArguments = {
      ...LAUNCH,
      adopt: {
        pid: 4242,
        scope: "seatd-spawn-seatd-dev-desktop-0001.scope",
        token: KEPT_TOKEN,
        replacement: 2,
      },
    };
    expect(parsePipeSpawn(pipeSpawnArgumentsOf(adoption))).toEqual({ ok: true, value: adoption });
  });

  test("reads back an adoption without a replacement generation, as an older launcher sends", () => {
    const adoption: PipeSpawnArguments = {
      ...LAUNCH,
      adopt: { pid: 4242, scope: "seatd-spawn-seatd-dev-desktop-0001.scope", token: KEPT_TOKEN },
    };
    expect(parsePipeSpawn(pipeSpawnArgumentsOf(adoption))).toEqual({ ok: true, value: adoption });
  });

  test.each([
    ["a relative program", { ...pipeSpawnArgumentsOf(LAUNCH), provider: "claude" }],
    ["a relative folder", { ...pipeSpawnArgumentsOf(LAUNCH), workDir: "project" }],
    ["an adoption with no pid", { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { token: KEPT_TOKEN } }],
    [
      "an adoption whose token is no seat token, as a host's or a role's could be",
      { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { pid: 4242, token: "kept" } },
    ],
    [
      "an adoption whose token is hex of another length",
      { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { pid: 4242, token: SHORT_TOKEN } },
    ],
    ["an adoption with no token", { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { pid: 4242 } }],
    [
      "an adoption with a negative replacement generation",
      { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { pid: 4242, token: KEPT_TOKEN, replacement: -1 } },
    ],
    [
      "an adoption with a fractional replacement generation",
      { ...pipeSpawnArgumentsOf(LAUNCH), adopt: { pid: 4242, token: KEPT_TOKEN, replacement: 1.5 } },
    ],
  ])("refuses %s", (_case, args) => {
    expect(parsePipeSpawn(args)).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });
});

describe("pipeSpawn results", () => {
  test("reads a plan's argv, environment and scope", () => {
    const plan = {
      seat: "seatd-dev-desktop",
      token: "minted",
      argv: ["systemd-run", "--user", "--scope", "--", "/bin/claude"],
      env: Object.fromEntries([["SEATD_SEAT", "seatd-dev-desktop"]]),
      scope: "seatd-spawn-seatd-dev-desktop-0001.scope",
    };
    expect(readPipeSpawnResult(plan)).toEqual({ ok: true, value: plan });
  });

  test("reads the model switch a plan carries, including optional translatorArgs, and ignores a partial one", () => {
    const modelSwitch = {
      prefix: "claude-antigravity--",
      translator: "/home/user/.local/bin/seatd-pipe",
      translatorArgs: ["--acp"],
      standInFlag: "--stands-in-for",
    };
    const plan = {
      seat: "seatd-dev-desktop",
      token: "minted",
      argv: ["/bin/claude"],
      env: {},
      modelSwitch,
    };
    expect(readPipeSpawnResult(plan)).toEqual({
      ok: true,
      value: { ...plan, scope: undefined, modelSwitch },
    });
    const { translator: _translator, ...partial } = modelSwitch;
    expect(readPipeSpawnResult({ ...plan, modelSwitch: partial })).toEqual({
      ok: true,
      value: { seat: "seatd-dev-desktop", token: "minted", argv: ["/bin/claude"], env: {}, scope: undefined },
    });
  });
});

describe("pipeSpawn's Desktop session", () => {
  test("reads back the Desktop session that started the launcher, on a launch and on an adoption", () => {
    const linked: PipeSpawnArguments = { ...LAUNCH, hostSession: DESKTOP_SESSION };
    expect(parsePipeSpawn(pipeSpawnArgumentsOf(linked))).toEqual({ ok: true, value: linked });
    const adoption: PipeSpawnArguments = {
      ...linked,
      adopt: { pid: 4242, scope: undefined, token: KEPT_TOKEN },
    };
    expect(parsePipeSpawn(pipeSpawnArgumentsOf(adoption))).toEqual({ ok: true, value: adoption });
  });

  test("sends no host session field for a launch that has none, as a launcher built before it sent", () => {
    expect(pipeSpawnArgumentsOf(LAUNCH)).not.toHaveProperty("hostSession");
    expect(parsePipeSpawn({ ...pipeSpawnArgumentsOf(LAUNCH), hostSession: null })).toEqual({
      ok: true,
      value: LAUNCH,
    });
  });

  test.each([
    [
      "a host session that is not Desktop's local_ id",
      { ...pipeSpawnArgumentsOf(LAUNCH), hostSession: "2c9c7404-6835-4311-8fff-b11ab2550f7c" },
    ],
    [
      "a host session in upper case",
      { ...pipeSpawnArgumentsOf(LAUNCH), hostSession: DESKTOP_SESSION.toUpperCase() },
    ],
    [
      "a host session with more after the id",
      { ...pipeSpawnArgumentsOf(LAUNCH), hostSession: `${DESKTOP_SESSION}\n` },
    ],
    ["a host session that is not a string", { ...pipeSpawnArgumentsOf(LAUNCH), hostSession: 7 }],
  ])("refuses %s", (_case, args) => {
    expect(parsePipeSpawn(args)).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });
});

describe("pipeReport", () => {
  const reports: readonly PipeReportArguments[] = [
    { seat: "desk", token: "minted", event: { kind: "started", pid: 4242 } },
    { seat: "desk", token: "minted", event: { kind: "failed", reason: "systemd-run is missing" } },
    { seat: "desk", token: "minted", event: { kind: "exited", code: 0, signal: undefined } },
    { seat: "desk", token: "minted", event: { kind: "exited", code: undefined, signal: "SIGTERM" } },
    { seat: "desk", token: "minted", event: { kind: "replacing" }, replacement: 2 },
    { seat: "desk", token: "minted", event: { kind: "replaced", pid: 4343 }, replacement: 2 },
  ];

  test.each(reports.map((report) => [report.event.kind, report] as const))(
    "reads back %s",
    (_kind, report) => {
      expect(parsePipeReport(pipeReportArgumentsOf(report))).toEqual({ ok: true, value: report });
    },
  );

  test.each([
    ["a start with no pid", { seat: "desk", token: "t", event: "started" }],
    ["an exit code out of range", { seat: "desk", token: "t", event: "exited", code: 300 }],
    ["a replacement with no pid", { seat: "desk", token: "t", event: "replaced" }],
    [
      "a replacement generation below zero",
      { seat: "desk", token: "t", event: "replacing", replacement: -1 },
    ],
    ["an event it does not know", { seat: "desk", token: "t", event: "paused" }],
  ])("refuses %s", (_case, args) => {
    expect(parsePipeReport(args)).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });
});

describe("the plan's one-shot bypass", () => {
  const wrapperPlan = {
    seat: "seatd-dev-desktop",
    token: "minted",
    argv: ["systemd-run", "--user", "--scope", "--", "/bin/claude"],
    env: {},
    scope: "seatd-spawn-seatd-dev-desktop-0001.scope",
  };

  test("reads the one-shot bypass a plan carries, as its last field", () => {
    expect(readPipeSpawnResult({ ...wrapperPlan, firstLaunchBypass: true })).toEqual({
      ok: true,
      value: { ...wrapperPlan, firstLaunchBypass: true },
    });
  });

  test("reads custom bypassArgs when a profile overrides the default bypass flags", () => {
    const nonStringArg = 7;
    expect(
      readPipeSpawnResult({ ...wrapperPlan, firstLaunchBypass: true, bypassArgs: ["--no-confirm"] }),
    ).toEqual({
      ok: true,
      value: { ...wrapperPlan, firstLaunchBypass: true, bypassArgs: ["--no-confirm"] },
    });
    expect(
      readPipeSpawnResult({ ...wrapperPlan, firstLaunchBypass: true, bypassArgs: [nonStringArg] }),
    ).toEqual({
      ok: true,
      value: { ...wrapperPlan, firstLaunchBypass: true },
    });
  });

  test("reads a plan with no bypass as a plan without the field, as an older launcher does", () => {
    const plan = { seat: "desk", token: "minted", argv: ["/bin/claude"], env: {} };
    expect(readPipeSpawnResult(plan)).toEqual({ ok: true, value: { ...plan, scope: undefined } });
  });

  test.each([
    ["a bypass that is not true", { firstLaunchBypass: "yes" }],
    ["a bypass that is false", { firstLaunchBypass: false }],
    ["a bypass that is null", { firstLaunchBypass: null }],
  ])(
    "reads a plan whose bypass is %s without the field, as a field no launch is acted on by",
    (_case, extra) => {
      const plan = { seat: "desk", token: "minted", argv: ["/bin/claude"], env: {}, ...extra };
      expect(readPipeSpawnResult(plan)).toEqual({
        ok: true,
        value: { seat: "desk", token: "minted", argv: ["/bin/claude"], env: {}, scope: undefined },
      });
    },
  );
});
