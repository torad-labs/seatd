import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  createRecording,
  drive,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/** `seatd-send`'s exit codes: 2 for a bad invocation, 3 when the daemon has no such seat, 4 for any other failure. */
const EXIT_BAD_INVOCATION = 2;
const EXIT_UNKNOWN_SEAT = 3;
const EXIT_FAILED = 4;
const SEND_TEST_TIMEOUT_MS = 30_000;
/** How many times the screen is read before the wait gives up, and how far the clock moves between reads. */
const SCREEN_LOOKS = 2000;
const CLOCK_SLICE_MS = 5;

/**
 * `seatd-send` over a booted daemon: the CLI runs as a subprocess with TORAD_FLEET_ROOT pointed
 * at the test home, finds the socket and the host token the way the fleet's host tools do, and
 * types into a sim seat. A sim seat answers each write a caller makes with its next scripted output
 * whatever the bytes are, so the bytes are read where they reach the seat, from a recording launcher,
 * and the scripted line reaching the screen shows the daemon took the write.
 *
 * A host token may hold several connections at once (15-fleet-commands.md section 6), so the
 * harness's host client can stay connected while the subprocess runs.
 */

const sendMainPath = Bun.fileURLToPath(new URL("../../cli/src/send/main.ts", import.meta.url));

const cleanups = createCleanups();

afterEach(cleanups.runAll);

interface SendRun {
  readonly exitCode: number;
  readonly stderr: string;
}

/** Runs seatd-send once as a subprocess, with the fleet root pointed at the given folder. */
async function runSend(rootDir: string, args: readonly string[]): Promise<SendRun> {
  const inherited = Object.entries(process.env).filter(([key]) => key !== "SEATD_ROOT");
  const env = Object.fromEntries([...inherited, ["TORAD_FLEET_ROOT", rootDir]]);
  const child = Bun.spawn([process.execPath, sendMainPath, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  return { exitCode, stderr };
}

/** Runs seatd-send against a booted daemon, driving its manual clock until the subprocess exits. */
function sendTo(daemon: BootedDaemon, args: readonly string[]): Promise<SendRun> {
  return drive(daemon.root, runSend(daemon.home.rootDir, args));
}

/** Reads the seat's screen through the host client until it holds the expected text, or the slices run out. */
async function screenWhen(daemon: BootedDaemon, seat: string, expected: string): Promise<string> {
  let frameText = "";
  for (let slice = 0; slice < SCREEN_LOOKS; slice += 1) {
    const screen = unwrap(await daemon.host.readScreen(seat));
    if ("frame" in screen && typeof screen.frame === "string") {
      frameText = screen.frame;
    }
    if (frameText.includes(expected)) {
      return frameText;
    }
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    await Bun.sleep(1);
  }
  return frameText;
}

describe("seatd-send: what it types", () => {
  test(
    "types the text into the seat while the host client stays connected; the scripted answer reaches the screen",
    async () => {
      const recording = createRecording();
      const daemon = await cleanups.startDaemon({
        launcher: recordingLauncher(recording, { scriptFor: scriptOf(["the seat answered\r\n"]) }),
      });
      unwrap(await daemon.host.spawn({ seat: "alpha", provider: "claude" }));

      const sent = await sendTo(daemon, ["alpha", "hello", "seat"]);
      expect(sent.exitCode).toBe(0);
      // The words, joined by one space, then Enter, in one write.
      expect(recording.typedInto("alpha")).toEqual(["hello seat\r"]);

      expect(daemon.host.isOpen).toBe(true);
      expect(await screenWhen(daemon, "alpha", "the seat answered")).toContain("the seat answered");
    },
    SEND_TEST_TIMEOUT_MS,
  );
});

describe("seatd-send: what it refuses", () => {
  test(
    "a seat that does not exist exits 3",
    async () => {
      const daemon = await cleanups.startDaemon();

      const sent = await sendTo(daemon, ["ghost", "boo"]);
      expect(sent.exitCode).toBe(EXIT_UNKNOWN_SEAT);
      expect(sent.stderr).toContain("ghost");
    },
    SEND_TEST_TIMEOUT_MS,
  );

  test(
    "a bad invocation prints usage to stderr and exits 2",
    async () => {
      const noArgs = await runSend("/tmp/seatd-send-unused-root", []);
      expect(noArgs.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(noArgs.stderr).toContain("usage: seatd-send");
      expect(noArgs.stderr).toContain("not a message or");

      const noText = await runSend("/tmp/seatd-send-unused-root", ["alpha"]);
      expect(noText.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(noText.stderr).toContain("usage: seatd-send");
    },
    SEND_TEST_TIMEOUT_MS,
  );

  test(
    "a root with no daemon exits 4",
    async () => {
      const sent = await runSend("/tmp/seatd-send-unused-root", ["alpha", "hello"]);
      expect(sent.exitCode).toBe(EXIT_FAILED);
      expect(sent.stderr).toContain("no host token");
    },
    SEND_TEST_TIMEOUT_MS,
  );
});
