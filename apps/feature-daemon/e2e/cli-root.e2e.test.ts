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
const VERSION_REACHABLE =
  /^seatd \d+\.\d+\.\d+\n {2}build {9}from source \(Bun [^)]+\)\n {2}daemon {8}reachable · protocol 1 · \d+ capabilities\n {2}daemon build {2}from source \(Bun [^)]+\)\n$/u;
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

/** The capabilities `version --json` reports the daemon advertised in its hello. */
function daemonCapabilitiesOf(result: Readonly<Record<string, unknown>> | undefined): unknown {
  const daemon = result?.daemon;
  if (typeof daemon !== "object" || daemon === null || !("capabilities" in daemon)) {
    throw new Error(`version --json named no daemon capabilities: ${JSON.stringify(result)}`);
  }
  return daemon.capabilities;
}

describe("naming the root", () => {
  test(
    "--root names the daemon when the environment points somewhere else",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

      const run = await seatdAt("/tmp/seatd-cli-e2e-nowhere", [
        "--root",
        daemon.home.rootDir,
        "--json",
        "whoami",
      ]);

      expect(run.exitCode).toBe(0);
      expect(jsonOf(run).ok).toBe(true);
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "SEATD_ROOT finds the daemon as TORAD_FLEET_ROOT does, and the two disagreeing exit 4 naming both",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
      const { rootDir } = daemon.home;

      const byNewName = await seatdAt("/tmp/seatd-cli-e2e-unused", ["--json", "whoami"], {
        env: [
          ["SEATD_ROOT", rootDir],
          ["TORAD_FLEET_ROOT", rootDir],
        ],
      });
      expect(byNewName.exitCode).toBe(0);
      expect(jsonOf(byNewName).ok).toBe(true);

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
    "doctor fails at the socket and exits 4, and version still answers",
    async () => {
      const empty = await world.newHome();
      const nowhere = `${empty.dir}/no-daemon-here`;

      const doctor = await seatdAt(nowhere, ["doctor"]);
      expect(doctor.exitCode).toBe(EXIT_FAILED);
      expect(doctor.stdout).toContain(`✗ socket        no socket at ${nowhere}/seatd.sock`);
      expect(doctor.stdout).toContain("○ hello");
      expect(doctor.stdout).toContain("✗ holder        no holder at ");
      expect(doctor.stdout).toMatch(DOCTOR_FAILED_VERDICT);

      const doctorJson = jsonOf(await seatdAt(nowhere, ["--json", "doctor"]));
      expect(doctorJson).toMatchObject({ ok: false, command: "doctor", error: "DOCTOR_FAILED" });

      const version = await seatdAt(nowhere, ["version"]);
      expect(version.exitCode).toBe(0);
      expect(version.stdout).toMatch(VERSION_UNREACHABLE);
      const versionJson = jsonOf(await seatdAt(nowhere, ["--json", "version"]));
      expect(versionJson.result).toMatchObject({ daemon: { reachable: false } });

      const list = await seatdAt(nowhere, ["--json", "list"]);
      expect(list.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(list)).toMatchObject({ ok: false, error: "NO_TOKEN" });
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "a token on disk with nothing listening is a stale socket: the token check passes, and its value is not printed",
    async () => {
      const home = await world.newHome();
      const secret = "ab".repeat(TOKEN_BYTES);
      await Bun.write(`${home.rootDir}/host.token`, `${secret}\n`);

      const doctor = await seatdAt(home.rootDir, ["doctor"]);

      expect(doctor.exitCode).toBe(EXIT_FAILED);
      expect(doctor.stdout).toContain(`✓ token         ${home.rootDir}/host.token`);
      expect(doctor.stdout).toContain("✗ socket");
      expect(doctor.stdout).not.toContain(secret);
      expect(doctor.stderr).not.toContain(secret);
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("a root with a daemon", () => {
  test(
    "doctor is green and version shows its protocol and capabilities",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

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

      const version = await seatd(daemon, ["version"]);
      expect(version.exitCode).toBe(0);
      expect(version.stdout).toMatch(VERSION_REACHABLE);
      const versionJson = jsonOf(await seatd(daemon, ["--json", "version"]));
      expect(versionJson.result).toMatchObject({
        daemon: {
          reachable: true,
          protocolVersion: 1,
          capabilities: expect.arrayContaining([
            "attach-event-diverged",
            "fleet-lifecycle",
            "fleet-messaging",
            "fleet-status",
            "exit-detail",
            "seat-lifecycle",
            "seat-messaging",
            "seat-status",
          ]),
        },
      });
      // The build's own list, read with no daemon, is the list a daemon of this build says hello with.
      expect(versionJson.result?.capabilities).toEqual(daemonCapabilitiesOf(versionJson.result));
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("the profiles a daemon judges", () => {
  test(
    "doctor's profiles line is the daemon's own verdict on its file, which it judges as a reload would",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });
      const file = `${daemon.home.rootDir}/harness-profiles.json`;

      await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "goose" }]));
      const usable = await seatd(daemon, ["doctor"]);
      expect(usable.exitCode).toBe(0);
      expect(usable.stdout).toContain(
        `✓ profiles      the daemon would load 1 configured profile(s) from ${file}`,
      );

      await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "" }]));
      const refused = await seatd(daemon, ["doctor"]);
      expect(refused.exitCode).toBe(EXIT_FAILED);
      expect(refused.stdout).toContain("✗ profiles      the daemon would keep the profiles it has: ");
      expect(refused.stdout).toContain("executable must be a non-empty string");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
