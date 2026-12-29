import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type CliRun, EXIT_UNKNOWN_SEAT, spawnCli } from "./_cli.ts";
import { type BootedDaemon, drive, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

const SEND_TEST_TIMEOUT_MS = 30_000;

/**
 * `seatd-send` over a booted daemon: the CLI runs as a subprocess with TORAD_FLEET_ROOT pointed
 * at the test home, finds the socket and the host token the way the fleet's host tools do, and
 * types into a sim seat. A sim seat answers each write a caller makes with its next scripted output
 * whatever the bytes are, so the bytes are read where they reach the seat, from a recording launcher,
 * and the scripted line reaching the screen shows the daemon took the write.
 *
 * A host token may hold several connections at once, so the harness's host client can stay
 * connected while the subprocess runs.
 */

const SEND_ENTRY = Bun.fileURLToPath(new URL("../../cli/src/send/main.ts", import.meta.url));

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** Runs seatd-send against a booted daemon, driving its manual clock until the subprocess exits. */
function sendTo(daemon: BootedDaemon, args: readonly string[]): Promise<CliRun> {
  const { run } = spawnCli({ entry: SEND_ENTRY, args, rootDir: daemon.home.rootDir, options: {} });
  return drive(daemon.root, run);
}

describe("seatd-send: what it types", () => {
  test(
    "an unknown target gets exit 3 and writes nothing; the named seat receives only its own bytes",
    async () => {
      const recording = createRecording();
      const daemon = await cleanups.startDaemon({
        launcher: recordingLauncher(recording, { scriptFor: scriptOf(["the seat answered\r\n"]) }),
      });
      unwrap(await daemon.host.spawn({ seat: "alpha", provider: "claude" }));

      const missing = await sendTo(daemon, ["ghost", "boo"]);
      expect(missing.exitCode).toBe(EXIT_UNKNOWN_SEAT);
      expect(missing.stderr).toContain("ghost");
      expect(recording.typedInto("alpha")).toEqual([]);

      const sent = await sendTo(daemon, ["alpha", "hello", "seat"]);
      expect(sent.exitCode).toBe(0);
      // The words, joined by one space, then Enter, in one write.
      expect(recording.typedInto("alpha")).toEqual(["hello seat\r"]);

      expect(daemon.host.isOpen).toBe(true);
      await awaitValue(
        daemon,
        async () => {
          const screen = unwrap(await daemon.host.readScreen("alpha"));
          return ("frame" in screen && screen.frame.includes("the seat answered")) || undefined;
        },
        { what: "the seat's answer on its screen" },
      );
    },
    SEND_TEST_TIMEOUT_MS,
  );
});
