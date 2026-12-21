import { afterAll, describe, expect, test } from "@seatd/host/_linux-tests";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { runToText } from "./_process-runs.ts";
import { newScopes, prepared, SWAP_MAX_PROPERTY, seatNamed } from "./_seat-scopes-fixtures.ts";
import {
  canStartRealScopes,
  installScript,
  properties,
  realProgram,
  SCAN_TIMEOUT_MS,
  SLEEP_FOREVER,
  scopesFound,
  scratchFolders,
  showScope,
  startInScope,
  stopLeftoverScopes,
  stopScope,
  untilState,
} from "./_seat-scopes-host.ts";

const MEBIBYTE = 1_048_576;
const MEMORY_HIGH_MEBIBYTES = 256;
const MEMORY_MAX_MEBIBYTES = 512;
const MEMORY_HIGH_BYTES: string = String(MEMORY_HIGH_MEBIBYTES * MEBIBYTE);
const MEMORY_MAX_BYTES: string = String(MEMORY_MAX_MEBIBYTES * MEBIBYTE);
/** systemd reports `KillSignal=SIGHUP` as the signal's number. */
const SIGHUP_NUMBER = "1";
/** A process that dies of a signal exits with 128 plus the signal's number. */
const SIGHUP_EXIT_CODE = 129;
const CASE_TIMEOUT_MS = 20_000;
const FLOOD_CASE_TIMEOUT_MS = 60_000;
const SHORT_STOP_TIMEOUT_MS = 300;
/** Whether a flood is killed or exits first is a race, so the scan runs this many times. */
const FLOOD_SCAN_RUNS = 20;
const LITERAL_ARGUMENTS = [
  ["$", "{HOME}"].join(""),
  "$HOME",
  "$(cat brief.md)",
  "first\nsecond",
  "a;b > c & d",
];

const hasRealScopes = canStartRealScopes();
/** Who is in a scope, as the daemon reads it on Linux. */
const membership = createCgroupMembership();
/** The folders this file's tests make, which afterAll removes once every test in the file is done. */
const scratch = scratchFolders();
afterAll(scratch.removeAll);
afterAll(stopLeftoverScopes);

describeRealScopes("literal command arguments", () => {
  test("passes environment references, punctuation and newlines to the executable unchanged", async () => {
    const { scopes } = newScopes();
    const launch = prepared(scopes, seatNamed("literal-argv"));
    const child = Bun.spawn([...launch.argvPrefix, "/usr/bin/printf", "%s\n", ...LITERAL_ARGUMENTS], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    expect({ code: await child.exited, errors }).toMatchObject({ code: 0 });
    expect(output).toBe(`${LITERAL_ARGUMENTS.join("\n")}\n`);
  });
});

/** A group of tests that run only where a real scope can start, and that removes what a dead run left. */
function describeRealScopes(subject: string, body: () => void): void {
  describe.skipIf(!hasRealScopes)(
    `a real scope (needs systemd-run and a systemd user manager): ${subject}`,
    () => {
      body();
    },
  );
}

describeRealScopes("its caps and its stop", () => {
  test(
    "holds the seat's process under its caps, and stop empties it",
    async () => {
      const { scopes } = newScopes();
      const running = await startInScope(scopes, { name: "lifecycle", script: SLEEP_FOREVER });
      try {
        const { scope, subprocess } = running;
        // The scope exists and its properties are the ones asked for.
        expect(await scopesFound(scopes)).toContain(scope);
        expect(
          await showScope(scope, ["MemoryHigh", "MemoryMax", SWAP_MAX_PROPERTY, "TasksMax", "KillSignal"]),
        ).toEqual(
          properties(
            ["MemoryHigh", MEMORY_HIGH_BYTES],
            ["MemoryMax", MEMORY_MAX_BYTES],
            [SWAP_MAX_PROPERTY, "0"],
            ["TasksMax", "4096"],
            ["KillSignal", SIGHUP_NUMBER],
          ),
        );
        expect(await showScope(scope, ["CPUQuotaPerSecUSec", "TimeoutStopUSec"])).toEqual(
          properties(["CPUQuotaPerSecUSec", "8s"], ["TimeoutStopUSec", "8s"]),
        );
        // A scope that ends failed is unloaded as one that ends cleanly is, and ungrouped scopes sit in app-seatd.slice.
        expect(await showScope(scope, ["CollectMode", "Slice"])).toEqual(
          properties(["CollectMode", "inactive-or-failed"], ["Slice", "app-seatd.slice"]),
        );
        // The scope is delegated, so a ceiling nested in it outlives a change to the scope's own properties.
        expect(await showScope(scope, ["Delegate"])).toEqual(properties(["Delegate", "yes"]));
        // A host supervisor may own the live OOM score; the controlled launch tests cover choom's arguments.

        // The leader is in the scope, and nothing else we know of is.
        const key = { id: scope, leader: subprocess.pid };
        expect(membership.membership(key, subprocess.pid)).toBe("inside");
        expect(membership.membership(key, process.pid)).toBe("outside");

        expect(await scopes.stop(scope)).toBe("stopped");

        // Stopping sent the leader SIGHUP, and the scope is gone with it.
        expect(await subprocess.exited).toBe(SIGHUP_EXIT_CODE);
        expect(subprocess.signalCode).toBe("SIGHUP");
        expect(await scopesFound(scopes)).not.toContain(scope);
        expect(membership.membership(key, subprocess.pid)).toBe("outside");
        expect(await scopes.stop(scope)).toBe("gone");
      } finally {
        await stopScope(scopes, running);
      }
    },
    CASE_TIMEOUT_MS,
  );
});

describeRealScopes("without choom", () => {
  test(
    "the seat still runs under its caps in its scope",
    async () => {
      const folder = await scratch.folderWithRealPrograms("systemd-run", "systemctl");
      const { scopes } = newScopes({ binaryDirectories: [folder] });
      const running = await startInScope(scopes, { name: "nochoom", script: SLEEP_FOREVER });
      try {
        const { scope, subprocess } = running;
        expect(running.hasChoom).toBe(false);
        expect(await scopesFound(scopes)).toContain(scope);
        expect(await showScope(scope, ["MemoryMax", "TasksMax"])).toEqual(
          properties(["MemoryMax", MEMORY_MAX_BYTES], ["TasksMax", "4096"]),
        );
        expect(membership.membership({ id: scope, leader: subprocess.pid }, subprocess.pid)).toBe("inside");
      } finally {
        await stopScope(scopes, running);
      }
    },
    CASE_TIMEOUT_MS,
  );
});

describeRealScopes("a stop that does not finish", () => {
  test(
    "stop reports failed when systemctl outlives its timeout, and the scope is then stopped by force",
    async () => {
      // A process that ignores SIGHUP holds the stop until systemd's own 8 s SIGKILL.
      const { scopes, lines } = newScopes({ stopTimeoutMs: SHORT_STOP_TIMEOUT_MS });
      // A host without choom logs one warning when the adapter is made. Only what the stop logs is judged.
      const atStartup = lines.length;
      const running = await startInScope(scopes, {
        name: "stubborn",
        script: "trap '' HUP; echo ready; while :; do sleep 1; done",
      });
      try {
        expect(await scopes.stop(running.scope)).toBe("failed");
        expect(lines.slice(atStartup)).toMatchObject([{ level: "warn", message: "scope stop failed" }]);

        await runToText(["systemctl", "--user", "kill", "--signal=SIGKILL", running.scope]);
        // The 300 ms that forced the failure above is too short for any systemctl at a load average of
        // 124 to 150, where the stop of a killed scope read failed, so the second stop gets the default.
        const { scopes: patient } = newScopes();
        expect(["stopped", "gone"]).toContain(await patient.stop(running.scope));
      } finally {
        await stopScope(scopes, running);
      }
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a scope that is stopping is not counted as a survivor",
    async () => {
      const { scopes } = newScopes();
      const running = await startInScope(scopes, {
        name: "dying",
        script: "trap '' HUP; echo ready; while :; do sleep 1; done",
      });
      try {
        // The stop is requested and not awaited, so the scope is deactivating, held by SIGHUP's being ignored.
        const stopping = Bun.spawn({
          cmd: ["systemctl", "--user", "stop", running.scope],
          stdout: "ignore",
          stderr: "ignore",
        });
        await untilState(running.scope, "deactivating");

        expect(await scopesFound(scopes)).not.toContain(running.scope);

        await runToText(["systemctl", "--user", "kill", "--signal=SIGKILL", running.scope]);
        await stopping.exited;
      } finally {
        await stopScope(scopes, running);
      }
    },
    CASE_TIMEOUT_MS,
  );
});

describeRealScopes("a scan that fails", () => {
  test(
    "a failed scan is unknown, never an empty fleet, and the next good scan finds the scope again",
    async () => {
      // The adapter finds systemctl beside systemd-run, so a folder of its own holds a systemctl that
      // runs the real one until a marker file appears, and fails from then on.
      const folder = await scratch.folderWithRealPrograms("systemd-run", "choom");
      const marker = `${folder}/fail-now`;
      await installScript(
        `${folder}/systemctl`,
        `#!/bin/sh\nif [ -e ${marker} ]; then echo "Failed to connect to bus" >&2; exit 1; fi\nexec ${realProgram("systemctl")} "$@"\n`,
      );
      const { scopes, lines } = newScopes({ binaryDirectories: [folder] });
      // A host without choom logs one warning when the adapter is made. Only what the scan logs is judged.
      const atStartup = lines.length;
      const running = await startInScope(scopes, { name: "scan", script: SLEEP_FOREVER });
      try {
        await Bun.write(marker, "");

        // The very first scan fails: it answers that it does not know, not that no seat survives.
        expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({ kind: "unknown" });
        expect(lines.slice(atStartup)).toMatchObject([
          { level: "error", message: expect.stringContaining("scan failed") },
        ]);

        await Bun.file(marker).delete();

        expect(await scopesFound(scopes)).toContain(running.scope);
      } finally {
        // The stop below runs through this systemctl too, so the marker goes first, if it is still there.
        await runToText(["rm", "-f", marker]);
        await stopScope(scopes, running);
      }
    },
    CASE_TIMEOUT_MS,
  );
});

describeRealScopes("a scan that floods", () => {
  test(
    "a scan whose output floods past the cap is a failed scan, never a shorter fleet",
    async () => {
      // The same fake systemctl, flooding with a success status from the marker on. A flood the kill
      // misses used to come back as a clean scan of whatever part of it was read.
      const folder = await scratch.folderWithRealPrograms("systemd-run", "choom");
      const marker = `${folder}/flood-now`;
      await installScript(
        `${folder}/systemctl`,
        `#!/bin/sh\nif [ -e ${marker} ]; then head -c 400000 /dev/zero | tr '\\0' x; exit 0; fi\nexec ${realProgram("systemctl")} "$@"\n`,
      );
      const { scopes, lines } = newScopes({ binaryDirectories: [folder] });
      const running = await startInScope(scopes, { name: "flood", script: SLEEP_FOREVER });
      try {
        expect(await scopesFound(scopes)).toContain(running.scope);

        await Bun.write(marker, "");

        const scans = await Promise.all(
          Array.from({ length: FLOOD_SCAN_RUNS }, () => scopes.listSurvivors(SCAN_TIMEOUT_MS)),
        );
        for (const scan of scans) {
          expect(scan).toEqual({ kind: "unknown" });
        }
        expect(
          lines.filter((line) => line.level === "error" && line.message.includes("scan failed")),
        ).toHaveLength(FLOOD_SCAN_RUNS);
      } finally {
        // The stop below runs through this systemctl too, so the marker goes first, if it was ever written.
        await runToText(["rm", "-f", marker]);
        await stopScope(scopes, running);
      }
    },
    FLOOD_CASE_TIMEOUT_MS,
  );
});
