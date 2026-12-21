import { describe, expect, test } from "bun:test";
import { BUILD_HELLO_CAPABILITIES } from "@seatd/protocol/build-capabilities";
import { CAPABILITY } from "@seatd/protocol/capabilities";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { startDaemonHint } from "../cli/doctor-remediation.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { hostPlatform } from "../composition/platform.ts";

/*
 * What a new user meets before any daemon runs: `version --json` names this build and its host and says the daemon
 * is unreachable, `doctor` says what to do about every check that did not pass, and a command that finds no daemon
 * says how to start one. Each run is the whole command line against a root nothing has made.
 */

/** The next step on the platform the tests run on, as doctor-remediation.policy.ts says it. */
const START_HINT = startDaemonHint(hostPlatform());
const REFUSED_EXIT = 4;
const SHORT_COMMIT = /^[0-9a-f]{7,40}$/u;
const SEMVER = /^\d+\.\d+\.\d+/u;
const VERSION_LINE = /^seatd \d+\.\d+\.\d+$/u;
/** The human version's lines with no daemon: the version, the build, and the daemon unreachable. */
const VERSION_LINES = 3;
const FAILED_VERDICT = /^✗ \d+ of 8 checks failed$/u;

interface Run {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

/** A UTF-8 locale, so the marks are the ones a person's terminal shows. */
const UTF8: Readonly<Record<string, string>> = Object.fromEntries([["LANG", "C.UTF-8"]]);

async function run(argv: readonly string[], extra: Readonly<Record<string, string>> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: { ...UTF8, ...extra },
    cwd: "/",
    isStdinTty: false,
    output: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
    },
    readStdin: async () => "",
  };
  const code = await runSeatd({ argv: [...argv], environment });
  return { code, out, err };
}

/** A root folder no daemon has ever run in: nothing is at it. */
function nowhere(): string {
  return `/tmp/seatd-diagnostics-ux-${crypto.randomUUID()}`;
}

interface WireCheck {
  readonly name: string;
  readonly status: string;
  readonly detail: string;
  readonly remediation: string | null;
}

/** What a run printed on stdout, as JSON: the one line a script parses. */
interface Reply {
  readonly error?: string;
  readonly hint?: string;
  readonly result: {
    readonly commit?: string | null;
    readonly daemon?: { readonly reason: string };
    readonly checks?: readonly WireCheck[];
    readonly startOrder?: readonly string[];
  };
}

/** The JSON of the run's stdout, all its lines joined, so a second line fails to parse. */
function replyOf(result: Run): Reply {
  return JSON.parse(result.out.join("\n"));
}

/** The doctor's checks in a reply, by name. */
function checkNamed(reply: Reply, name: string): WireCheck | undefined {
  return reply.result.checks?.find((check) => check.name === name);
}

describe("version --json with no daemon", () => {
  test("names the build, its host, its protocol and what its daemon serves, says the daemon is unreachable and why, and exits 0", async () => {
    const result = await run(["version", "--json", "--root", nowhere()]);

    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const reply = replyOf(result);
    expect(reply).toMatchObject({
      ok: true,
      command: "version",
      result: {
        version: expect.stringMatching(SEMVER),
        platform: expect.any(String),
        arch: expect.any(String),
        bun: Bun.version,
        protocol: 1,
        capabilities: [...BUILD_HELLO_CAPABILITIES],
        schema: DATABASE_SCHEMA,
        screenLibrary: { loads: true, path: expect.stringContaining("libseatd_screen.") },
        build: { kind: "source", bun: Bun.version },
        daemon: {
          reachable: false,
          version: null,
          protocol: null,
          build: null,
          holderBuild: null,
          hint: START_HINT,
        },
      },
    });
    // The build's list is the hello's whole list, from the four protocol 1 names on, with no daemon to ask.
    expect(BUILD_HELLO_CAPABILITIES.slice(0, 1)).toEqual([CAPABILITY.attachEventDiverged]);
    expect(BUILD_HELLO_CAPABILITIES).toContain(CAPABILITY.seatLifecycle);
    const commit = reply.result.commit ?? null;
    expect(commit === null || SHORT_COMMIT.test(commit)).toBe(true);
    expect(reply.result.daemon?.reason).toContain("no host token");
  });

  test("the human version is three lines: the version, the build, and the daemon unreachable", async () => {
    const result = await run(["version", "--root", nowhere()]);

    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(VERSION_LINES);
    expect(result.out[0]).toMatch(VERSION_LINE);
    expect(result.out[1]).toBe(`  build   from source (Bun ${Bun.version})`);
    expect(result.out[2]).toStartWith("  daemon  unreachable: no host token at ");
  });
});

describe("doctor with no daemon", () => {
  test("every check has an ok, fail, warn or skipped status, and each one that did not pass says what to do", async () => {
    const result = await run(["doctor", "--json", "--root", nowhere()]);

    expect(result.code).toBe(REFUSED_EXIT);
    const reply = replyOf(result);
    expect(reply).toMatchObject({ ok: false, command: "doctor", error: "DOCTOR_FAILED" });
    const checks = reply.result.checks ?? [];
    expect(reply.result.startOrder).toEqual(["seatd-holder", "seatd-daemon"]);
    expect(checks.map((check) => check.name)).toEqual([
      "socket",
      "token",
      "hello",
      "capabilities",
      "profiles",
      "holder",
      "systemd",
      "build",
    ]);
    for (const check of checks) {
      expect(["ok", "fail", "warn", "skipped"]).toContain(check.status);
      expect(check.remediation !== null).toBe(check.status === "fail" || check.status === "warn");
    }
  });

  test("the socket and the holder fail, and say the holder starts before the daemon", async () => {
    const result = await run(["doctor", "--json", "--root", nowhere()]);

    const reply = replyOf(result);
    const socket = checkNamed(reply, "socket");
    const holder = checkNamed(reply, "holder");
    expect(socket).toMatchObject({ status: "fail", remediation: expect.stringContaining("holder first") });
    expect(holder).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("seatd-holder starts first, then seatd-daemon"),
      remediation: expect.stringContaining("start the terminal holder before the daemon"),
    });
  });

  test("the human report puts each remediation on the line under its check", async () => {
    const result = await run(["doctor", "--root", nowhere()]);

    expect(result.code).toBe(REFUSED_EXIT);
    const holderLine = result.out.findIndex((line) => line.startsWith("✗ holder"));
    expect(holderLine).toBeGreaterThan(-1);
    expect(result.out[holderLine + 1]).toStartWith("    → start the terminal holder before the daemon: ");
    expect(result.out.at(-1)).toMatch(FAILED_VERDICT);
  });
});

describe("a command that finds no daemon", () => {
  test("with no token keeps its refusal line and adds how to start the daemon", async () => {
    const root = nowhere();
    const result = await run(["list", "--root", root]);

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([
      `✗ seatd list: no host token at ${root}/host.token; is the daemon running?`,
      "  NO_TOKEN · exit 4",
      `  → ${START_HINT}`,
    ]);
  });

  test("that cannot connect keeps 'cannot reach the daemon' and adds the same next step", async () => {
    const result = await run(
      ["list", "--root", nowhere()],
      Object.fromEntries([["SEATD_SEAT_TOKEN", "a-token"]]),
    );

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.err[0]).toStartWith("✗ seatd list: cannot reach the daemon: ");
    expect(result.err.slice(1)).toEqual(["  UNREACHABLE · exit 4", `  → ${START_HINT}`]);
  });

  test("under --json the next step is a hint field, and nothing is printed as prose on stdout", async () => {
    const result = await run(["list", "--json", "--root", nowhere()]);

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.out).toHaveLength(1);
    expect(replyOf(result)).toMatchObject({ ok: false, error: "NO_TOKEN", hint: START_HINT });
  });
});

describe("a workspace command that finds no daemon", () => {
  test("refuses with REFUSED as it always did, naming NO_TOKEN as the cause, with the same hint", async () => {
    const result = await run(["workspace", "list", "--json", "--root", nowhere()]);

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.out).toHaveLength(1);
    expect(replyOf(result)).toMatchObject({
      ok: false,
      command: "workspace",
      action: "list",
      error: "REFUSED",
      cause: "NO_TOKEN",
      hint: START_HINT,
    });
  });

  test("in words keeps its cross line and adds the next step", async () => {
    const result = await run(["workspace", "list", "--root", nowhere()]);

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.err.slice(1)).toEqual(["  NO_TOKEN · exit 4", `  → ${START_HINT}`]);
  });
});
