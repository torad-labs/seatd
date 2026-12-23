import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { bootWithWorkDir, EXIT_FAILED, jsonOf, seatd, seatdAt, TOKEN_HEX_LENGTH } from "./_cli.ts";
import { createFleetWorld, FAST_TEST_TIMEOUT_MS, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/** Finding the daemon by root, and `doctor` and `version` with and without one. See `_cli.ts`. */

/** A token is 32 random bytes, which is 64 hex digits. */
const TOKEN_BYTES: number = TOKEN_HEX_LENGTH / 2;
/** Run from source, as the test daemon is: the build says so, and names no holder, as this daemon has none. */
const VERSION_UNREACHABLE =
  /^seatd \d+\.\d+\.\d+\n {2}build {3}from source \(Bun [^)]+\)\n {2}daemon {2}unreachable: /u;
/**
 * The socket's next step: the start command where the service is installed, or that it is not, which is what a test's
 * private HOME holds on a Mac and depends on the host's user manager on Linux.
 */
const NEXT_STEP = /^ +→ (?:start the daemon|the seatd service is not installed)/u;
const DOCTOR_SOCKET_LINE = /^✓ socket {8}.*seatd\.sock$/u;
const DOCTOR_TOKEN_LINE = /^✓ token {9}.*host\.token$/u;
const DOCTOR_HELLO_LINE = /^✓ hello {9}protocol 1$/u;
const DOCTOR_CAPABILITIES_LINE = /^✓ capabilities {2}\d+ advertised, every required one present$/u;
const DOCTOR_PROFILES_LINE = /^✓ profiles {6}.+$/u;
/** The test daemon keeps its terminals itself, so no holder listens beside it: a warning, with how to start one. */
const DOCTOR_HOLDER_LINE = /^! holder {8}no holder at .*holder\.sock; the daemon runs without one$/u;
const DOCTOR_HOLDER_STEP = /^ {4}→ without its holder the daemon stops within 10 s unless/u;
const DOCTOR_SYSTEMD_LINE = /^✓ systemd {7}.+$/u;
/** Both run from source here, so there is no build to compare, and the check says so without a fault. */
const DOCTOR_BUILD_LINE = /^✓ build {9}nothing to compare, as one runs from source: /u;
const DOCTOR_PASSED_VERDICT = /^✓ all 8 checks passed, 1 with a warning$/u;
const DOCTOR_FAILED_VERDICT = /^✗ [3-4] of 8 checks failed$/mu;

const world = createFleetWorld();
afterEach(world.runAll);

describe("naming the root", () => {
  test(
    "--root overrides the environment, matching root names identify the same host and a conflict exits 4",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

      const { rootDir } = daemon.home;
      const run = await seatdAt("/tmp/seatd-cli-e2e-nowhere", ["--root", rootDir, "--json", "whoami"]);
      expect(run.exitCode).toBe(0);
      const host = jsonOf(run);
      expect(host).toMatchObject({ ok: true, command: "whoami", result: { seat: "host" } });

      const byNewName = await seatdAt("/tmp/seatd-cli-e2e-unused", ["--json", "whoami"], {
        env: [
          ["SEATD_ROOT", rootDir],
          ["TORAD_FLEET_ROOT", rootDir],
        ],
      });
      expect(byNewName.exitCode).toBe(0);
      expect(jsonOf(byNewName)).toEqual(host);

      const twoRoots = await seatdAt(rootDir, ["--json", "whoami"], {
        env: [["SEATD_ROOT", "/tmp/seatd-cli-e2e-elsewhere"]],
      });
      expect(twoRoots.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(twoRoots)).toEqual({
        ok: false,
        command: "whoami",
        error: "NAME_CONFLICT",
        reason:
          "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
      });
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("a root with no daemon", () => {
  test(
    "adding a stale token changes the diagnosis, not the socket failure or exit status",
    async () => {
      const empty = await world.newHome();
      const nowhere = `${empty.dir}/no-daemon-here`;

      const doctor = await seatdAt(nowhere, ["doctor"]);
      expect(doctor.exitCode).toBe(EXIT_FAILED);
      expect(doctor.stdout).toStartWith(`✗ socket        no socket at ${nowhere}/seatd.sock`);
      expect(doctor.stdout).toContain("○ hello");
      expect(doctor.stdout).toContain("✗ holder        no holder at ");
      expect(doctor.stdout).toMatch(DOCTOR_FAILED_VERDICT);
      const lines = doctor.stdout.trimEnd().split("\n");
      expect(lines[1]).toMatch(NEXT_STEP);
      const crossed = lines.filter((line) => line.startsWith("✗ "));
      expect(lines.at(-1)).toBe(`✗ ${crossed.length - 1} of 8 checks failed`);
      expect(lines.filter((line) => line.includes("checks failed"))).toHaveLength(1);

      expect(jsonOf(await seatdAt(nowhere, ["--json", "doctor"]))).toMatchObject({
        ok: false,
        command: "doctor",
        error: "DOCTOR_FAILED",
      });

      const version = await seatdAt(nowhere, ["version"]);
      expect(version.exitCode).toBe(0);
      expect(version.stdout).toMatch(VERSION_UNREACHABLE);
      const versionJson = jsonOf(await seatdAt(nowhere, ["--json", "version"]));
      expect(versionJson.result).toMatchObject({ daemon: { reachable: false } });

      const human = await seatdAt(nowhere, ["list"]);
      expect(human).toMatchObject({ exitCode: EXIT_FAILED, stdout: "" });
      expect(human.stderr).toContain("NO_TOKEN · exit 4");
      const list = await seatdAt(nowhere, ["--json", "list"]);
      expect(list.exitCode).toBe(human.exitCode);
      expect(jsonOf(list)).toMatchObject({ ok: false, error: "NO_TOKEN" });

      const secret = "ab".repeat(TOKEN_BYTES);
      await Bun.write(`${nowhere}/host.token`, `${secret}\n`);
      const stale = await seatdAt(nowhere, ["doctor"]);
      expect(stale.exitCode).toBe(EXIT_FAILED);
      expect(stale.stdout).toContain(`✓ token         ${nowhere}/host.token`);
      expect(stale.stdout).toContain("✗ socket");
      expect(stale.stdout + stale.stderr).not.toContain(secret);
      const unreachable = await seatdAt(nowhere, ["list", "--json"]);
      expect(unreachable.exitCode).toBe(list.exitCode);
      expect(jsonOf(unreachable)).toMatchObject({ ok: false, error: "UNREACHABLE" });
      expect(unreachable.stdout + unreachable.stderr).not.toContain(secret);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("the profiles a daemon judges", () => {
  test(
    "doctor reports the missing holder and changes only its profiles verdict as the file goes from absent to valid to invalid",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
      const { rootDir } = daemon.home;
      const doctor = await seatd(daemon, ["doctor"]);
      expect(doctor.exitCode).toBe(0);
      expect(doctor.stdout.trim().split("\n")).toEqual([
        expect.stringMatching(DOCTOR_SOCKET_LINE),
        expect.stringMatching(DOCTOR_TOKEN_LINE),
        expect.stringMatching(DOCTOR_HELLO_LINE),
        expect.stringMatching(DOCTOR_CAPABILITIES_LINE),
        expect.stringMatching(DOCTOR_PROFILES_LINE),
        expect.stringMatching(DOCTOR_HOLDER_LINE),
        expect.stringMatching(DOCTOR_HOLDER_STEP),
        expect.stringMatching(DOCTOR_SYSTEMD_LINE),
        expect.stringMatching(DOCTOR_BUILD_LINE),
        expect.stringMatching(DOCTOR_PASSED_VERDICT),
      ]);
      expect(doctor.stdout).toContain(`${rootDir}/seatd.sock`);
      expect(doctor.stdout).toContain(`${rootDir}/host.token`);

      const file = `${rootDir}/harness-profiles.json`;

      await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "goose" }]));
      const usable = await seatd(daemon, ["doctor"]);
      expect(usable.exitCode).toBe(0);
      expect(usable.stdout).toContain(
        `✓ profiles      the daemon would load 1 configured profile(s) from ${file}`,
      );

      await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "" }]));
      const refused = await seatd(daemon, ["doctor"]);
      expect(refused.exitCode).toBe(EXIT_FAILED);
      expect(refused.stdout.split("\n").slice(0, 2)).toEqual(doctor.stdout.split("\n").slice(0, 2));
      expect(refused.stdout).toContain("✗ profiles      the daemon would keep the profiles it has: ");
      expect(refused.stdout).toContain("executable must be a non-empty string");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
