import { describe, expect, test } from "bun:test";
import { refusal } from "./_verb-argument-rows.ts";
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
  test("both executable and working directory must be absolute", () => {
    const launch = pipeSpawnArgumentsOf(LAUNCH);
    for (const field of ["provider", "workDir"]) {
      expect<unknown>(parsePipeSpawn({ ...launch, [field]: "relative" })).toEqual(
        refusal(`pipeSpawn ${field} must be an absolute path`),
      );
    }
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

  test("adoption requires both a live pid shape and a full lowercase token", () => {
    const launch = pipeSpawnArgumentsOf(LAUNCH);
    expect<unknown>(parsePipeSpawn({ ...launch, adopt: { token: KEPT_TOKEN } })).toEqual(
      refusal("adopt.pid must be a positive safe integer"),
    );
    const fractionalGeneration = 1.5;
    for (const replacement of [-1, fractionalGeneration]) {
      expect(parsePipeSpawn({ ...launch, adopt: { pid: 4242, token: KEPT_TOKEN, replacement } }).ok).toBe(
        false,
      );
    }
    const invalid = refusal(
      "adopt.token must be the seat token the process carries: 64 lowercase hex digits",
    );
    expect<unknown>(parsePipeSpawn({ ...launch, adopt: { pid: 4242 } })).toEqual(invalid);
    for (const token of [KEPT_TOKEN.toUpperCase(), SHORT_TOKEN, `${KEPT_TOKEN}0`]) {
      expect<unknown>(parsePipeSpawn({ ...launch, adopt: { pid: 4242, token } })).toEqual(invalid);
    }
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
  test("desktop identity and adoption scope are independent optional fields", () => {
    for (const hostSession of [undefined, DESKTOP_SESSION]) {
      const linked: PipeSpawnArguments = { ...LAUNCH, hostSession };
      expect(parsePipeSpawn(pipeSpawnArgumentsOf(linked))).toEqual({ ok: true, value: linked });
      for (const scope of [undefined, "seatd-spawn-seatd-dev-desktop-0001.scope"]) {
        const adoption: PipeSpawnArguments = { ...linked, adopt: { pid: 4242, scope, token: KEPT_TOKEN } };
        expect(parsePipeSpawn(pipeSpawnArgumentsOf(adoption))).toEqual({ ok: true, value: adoption });
      }
    }
    expect(pipeSpawnArgumentsOf(LAUNCH)).not.toHaveProperty("hostSession");
    expect(parsePipeSpawn({ ...pipeSpawnArgumentsOf(LAUNCH), hostSession: null })).toEqual({
      ok: true,
      value: LAUNCH,
    });
  });

  test("the entire host session string must be a canonical Desktop id", () => {
    const launch = pipeSpawnArgumentsOf(LAUNCH);
    const invalid = refusal(
      "pipeSpawn hostSession must be a Claude Desktop session id: local_ and a lowercase uuid",
    );
    for (const hostSession of [DESKTOP_SESSION.toUpperCase(), `${DESKTOP_SESSION}\n`, false]) {
      expect<unknown>(parsePipeSpawn({ ...launch, hostSession })).toEqual(invalid);
    }
  });
});

describe("pipeReport", () => {
  test("a replacement stream preserves its seat, event order and the final process id", () => {
    const owner = { seat: "desk", token: "minted" };
    const reports: readonly PipeReportArguments[] = [
      { ...owner, event: { kind: "started", pid: 4242 } },
      { ...owner, event: { kind: "replacing" }, replacement: 2 },
      { ...owner, event: { kind: "replaced", pid: 4343 }, replacement: 2 },
      { ...owner, event: { kind: "exited", code: 0, signal: undefined } },
    ];
    const frames = reports.map(pipeReportArgumentsOf);
    expect(frames).toEqual([
      { ...owner, event: "started", pid: 4242 },
      { ...owner, event: "replacing", replacement: 2 },
      { ...owner, event: "replaced", pid: 4343, replacement: 2 },
      { ...owner, event: "exited", code: 0, signal: null },
    ]);
    expect(frames.map(parsePipeReport)).toEqual(reports.map((value) => ({ ok: true, value })));
  });

  test("failure before startup and a signal exit are distinct from exit zero", () => {
    const owner = { seat: "desk", token: "minted" };
    const failed: PipeReportArguments = {
      ...owner,
      event: { kind: "failed", reason: "systemd-run is missing" },
    };
    const signaled: PipeReportArguments = {
      ...owner,
      event: { kind: "exited", code: undefined, signal: "SIGTERM" },
    };
    expect(parsePipeReport(pipeReportArgumentsOf(failed))).toEqual({ ok: true, value: failed });
    expect(parsePipeReport(pipeReportArgumentsOf(signaled))).toEqual({ ok: true, value: signaled });
  });

  test("only recognized process events carrying a valid pid can report a new writer", () => {
    const owner = { seat: "desk", token: "t" };
    expect(parsePipeReport({ ...owner, event: "replacing", replacement: -1 }).ok).toBe(false);
    for (const event of ["started", "replaced"]) {
      const reason = refusal(`pipeReport ${event} needs a positive safe integer pid`);
      expect<unknown>(parsePipeReport({ ...owner, event })).toEqual(reason);
      expect<unknown>(parsePipeReport({ ...owner, event, pid: 0 })).toEqual(reason);
      expect<unknown>(parsePipeReport({ ...owner, event, pid: Number.MAX_SAFE_INTEGER + 1 })).toEqual(reason);
    }
    expect<unknown>(parsePipeReport({ ...owner, event: "paused", pid: 1 })).toEqual(
      refusal("unknown pipeReport event: paused"),
    );
  });

  test("an exit status is exactly one unsigned byte when supplied", () => {
    const exit = { seat: "desk", token: "t", event: "exited" };
    const maximum = 255;
    for (let code = 0; code <= maximum; code += 1) {
      expect(parsePipeReport({ ...exit, code })).toMatchObject({
        ok: true,
        value: { event: { kind: "exited", code } },
      });
    }
    const fraction = 0.5;
    for (const code of [-1, maximum + 1, fraction, "0"]) {
      expect<unknown>(parsePipeReport({ ...exit, code })).toEqual(
        refusal("pipeReport code must be an integer from 0 to 255"),
      );
    }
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

  test("an enabled bypass uses defaults unless the profile supplies a complete argument list", () => {
    const enabled = { ...wrapperPlan, firstLaunchBypass: true } as const;
    const custom = { ...enabled, bypassArgs: ["--no-confirm"] };
    expect(readPipeSpawnResult(custom)).toEqual({ ok: true, value: custom });
    expect(readPipeSpawnResult(enabled)).toEqual({ ok: true, value: enabled });
    expect(readPipeSpawnResult({ ...enabled, bypassArgs: ["--one", false] })).toEqual({
      ok: true,
      value: enabled,
    });
  });

  test("truthy text cannot enable a bypass even with custom flags", () => {
    expect(readPipeSpawnResult({ ...wrapperPlan, firstLaunchBypass: "true", bypassArgs: ["--one"] })).toEqual(
      {
        ok: true,
        value: wrapperPlan,
      },
    );
  });
});
