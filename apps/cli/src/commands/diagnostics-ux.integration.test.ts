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
    readonly version?: string;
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

describe("version with no daemon", () => {
  test("names the build, its host and its protocol, says the daemon is unreachable and why, and exits 0", async () => {
    const root = nowhere();
    const result = await run(["version", "--json", "--root", root]);

    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const reply = replyOf(result);
    const { version } = reply.result;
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
    const human = await run(["version", "--root", root]);
    expect(human.code).toBe(0);
    expect(human.out).toEqual([
      `seatd ${version}`,
      `  build   from source (Bun ${Bun.version})`,
      `  daemon  unreachable: ${reply.result.daemon?.reason}`,
    ]);
  });
});

describe("doctor with no daemon", () => {
  test("every check has an ok, fail, warn or skipped status, and each one that did not pass says what to do", async () => {
    const root = nowhere();
    const result = await run(["doctor", "--json", "--root", root]);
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
    const socket = checks.find((check) => check.name === "socket");
    const holder = checks.find((check) => check.name === "holder");
    const nextStep = holder?.remediation;
    expect(socket).toMatchObject({ status: "fail", remediation: expect.stringContaining("holder first") });
    expect(holder).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("seatd-holder starts first, then seatd-daemon"),
      remediation: expect.stringContaining("start the terminal holder before the daemon"),
    });
    const human = await run(["doctor", "--root", root]);
    expect(human.code).toBe(result.code);
    expect(human.out[0]).toBe(`✗ socket        no socket at ${root}/seatd.sock; is the daemon running?`);
    expect(human.out).toContain(`✗ token         no host token at ${root}/host.token`);
    expect(human.out.some((line) => line.startsWith("○ hello"))).toBe(true);
    const holderLine = human.out.findIndex((line) => line.startsWith("✗ holder"));
    expect(holderLine).toBeGreaterThan(-1);
    expect(human.out[holderLine + 1]).toBe(`    → ${nextStep}`);
    expect(human.out.at(-1)).toMatch(FAILED_VERDICT);
  });
});

describe("a command that finds no daemon", () => {
  test("list and workspace list share the same missing-token cause and next step", async () => {
    const root = nowhere();
    const result = await run(["list", "--root", root]);

    expect(result.code).toBe(REFUSED_EXIT);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([
      `✗ seatd list: no host token at ${root}/host.token; is the daemon running?`,
      "  NO_TOKEN · exit 4",
      `  → ${START_HINT}`,
    ]);
    const json = await run(["list", "--json", "--root", root]);
    expect(json.code).toBe(result.code);
    expect(json.out).toHaveLength(1);
    const refusal = replyOf(json);
    expect(refusal).toMatchObject({ ok: false, error: "NO_TOKEN", hint: START_HINT });

    const workspace = await run(["workspace", "list", "--json", "--root", root]);
    expect(workspace.code).toBe(result.code);
    expect(workspace.out).toHaveLength(1);
    expect(replyOf(workspace)).toMatchObject({
      ok: false,
      command: "workspace",
      action: "list",
      error: "REFUSED",
      cause: refusal.error,
      hint: refusal.hint,
    });
    const human = await run(["workspace", "list", "--root", root]);
    expect(human.code).toBe(result.code);
    expect(human.err.slice(1)).toEqual(result.err.slice(1));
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
});
