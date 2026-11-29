import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import {
  type AttachChild,
  cleanUpAttach,
  driveResize,
  finishAttach,
  OUTPUT_WAIT_MS,
  runAttachAlone,
  spawnAttach,
  waitForSubstring,
  writeToChild,
} from "./_attach-child.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  createRecording,
  type Recording,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";

const ATTACH_FLOW_TIMEOUT_MS = 30_000;
const ATTACH_REFUSAL_TIMEOUT_MS = 10_000;
const CAPTURE_TEST_ROWS = 100;

async function sharedOutput(client: SeatdClient): Promise<string> {
  for await (const event of client.events()) {
    if (event.kind === "output" && event.chunk?.includes("shared-live") === true) {
      return event.chunk;
    }
  }
  throw new Error("viewer ended before shared output arrived");
}

const cleanups = createCleanups();

afterEach(cleanups.runAll);

interface AttachedSeat {
  readonly daemon: BootedDaemon;
  readonly recording: Recording;
  readonly attachHandle: AttachChild;
}

/** A daemon whose seat plays `script`, and a `seatd-attach` child attached to it in the given mode. */
async function startAttachedSeat(options: {
  readonly seat: string;
  readonly mode: "raw" | "viewport";
  readonly script: readonly string[];
}): Promise<AttachedSeat> {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(options.script) }),
  });
  unwrap(await daemon.host.spawn({ seat: options.seat, provider: "claude" }));
  const minted = unwrap(await daemon.host.mintAttachToken(options.seat));

  const attachHandle = await spawnAttach({
    seat: options.seat,
    mode: options.mode,
    homeDir: daemon.home.rootDir,
    token: minted.token,
  });
  cleanUpAttach(cleanups, attachHandle);
  return { daemon, recording, attachHandle };
}

describe("seatd-attach e2e: a seat attached raw", () => {
  test(
    "raw mode types, sees output, resizes and detaches with exit 0",
    async () => {
      const { daemon, recording, attachHandle } = await startAttachedSeat({
        seat: "attach-raw",
        mode: "raw",
        script: ["raw-seen-1\r\n", "raw-after-resize\r\n"],
      });

      // The child's stdin is a pipe, which holds what is written until the child reads it.
      await writeToChild(attachHandle, "hello raw\n");
      const sawFirst = await waitForSubstring(() => attachHandle.stdoutText, "raw-seen-1", {
        timeoutMs: OUTPUT_WAIT_MS,
        daemon,
      });
      expect(sawFirst, attachHandle.stderrText).toBe(true);

      // A raw attach sets the seat's PTY to the terminal's size.
      const resized = { cols: 100, rows: 30 };
      await driveResize({ attach: attachHandle, size: resized, seat: "attach-raw", recording, daemon });
      expect(recording.resizesOf("attach-raw")).toContainEqual(resized);

      await writeToChild(attachHandle, "again\n");
      const sawAfterResize = await waitForSubstring(() => attachHandle.stdoutText, "raw-after-resize", {
        timeoutMs: OUTPUT_WAIT_MS,
        daemon,
      });
      expect(sawAfterResize).toBe(true);
      // Raw mode hands the keys on as typed.
      expect(recording.typedInto("attach-raw").join("")).toBe("hello raw\nagain\n");

      expect(await finishAttach(attachHandle)).toBe(0);
    },
    ATTACH_FLOW_TIMEOUT_MS,
  );
});

describe("seatd-attach e2e: a seat attached as a viewport", () => {
  test(
    "viewport mode (--safe) types, sees output, resizes and detaches with exit 0",
    async () => {
      const { daemon, recording, attachHandle } = await startAttachedSeat({
        seat: "attach-viewport",
        mode: "viewport",
        script: ["viewport-seen-1\r\n", "viewport-after-resize\r\n"],
      });

      await writeToChild(attachHandle, "hello viewport\n");
      const sawFirst = await waitForSubstring(() => attachHandle.stdoutText, "viewport-seen-1", {
        timeoutMs: OUTPUT_WAIT_MS,
        daemon,
      });
      expect(sawFirst, attachHandle.stderrText).toBe(true);

      // A terminal larger than the canonical 80x24 grows the seat's grid, and its PTY with it.
      const resized = { cols: 120, rows: 40 };
      await driveResize({ attach: attachHandle, size: resized, seat: "attach-viewport", recording, daemon });
      expect(recording.resizesOf("attach-viewport")).toContainEqual(resized);

      await writeToChild(attachHandle, "again viewport\n");
      const sawAfterResize = await waitForSubstring(() => attachHandle.stdoutText, "viewport-after-resize", {
        timeoutMs: OUTPUT_WAIT_MS,
        daemon,
      });
      expect(sawAfterResize).toBe(true);
      expect(recording.typedInto("attach-viewport").join("")).toBe("hello viewport\nagain viewport\n");

      expect(await finishAttach(attachHandle)).toBe(0);
    },
    ATTACH_FLOW_TIMEOUT_MS,
  );
});

describe("seatd-attach e2e: a refused attach", () => {
  test(
    "bad invocation exits 2",
    async () => {
      const { exitCode, stderr } = await runAttachAlone([], "/tmp/seatd-bad-invocation-root");
      expect(exitCode).toBe(2);
      expect(stderr).toContain("usage: seatd-attach");
    },
    ATTACH_REFUSAL_TIMEOUT_MS,
  );

  test(
    "missing credential exits 1",
    async () => {
      const { exitCode, stderr } = await runAttachAlone(["ghost"], "/tmp/seatd-missing-cred-root");
      expect(exitCode).toBe(1);
      expect(stderr).toContain("attach:");
    },
    ATTACH_REFUSAL_TIMEOUT_MS,
  );
});

describe("several live viewers", () => {
  test("several viewers receive live output while another connection types", async () => {
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, { scriptFor: scriptOf(["shared-live\r\n"]) }),
    });
    const seat = "many-viewers";
    unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
    const first = await daemon.connect(daemon.hostToken);
    const second = await daemon.connect(daemon.hostToken);
    try {
      unwrap(await first.attach({ seat }));
      unwrap(await second.attach({ seat }));
      const observed = Promise.all([sharedOutput(first), sharedOutput(second)]);
      unwrap(await daemon.host.write({ seat, bytes: "typed once" }));
      expect(await observed).toEqual(["shared-live\r\n", "shared-live\r\n"]);
      expect(recording.typedInto(seat)).toEqual(["typed once"]);
    } finally {
      first.close();
      second.close();
    }
  });
});

describe("scrollback capture for tools", () => {
  test("captures off-screen output through the wire and the seatd capture command", async () => {
    const recording = createRecording();
    const rows = Array.from({ length: CAPTURE_TEST_ROWS }, (_, index) => `history-${index}`).join("\r\n");
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, { scriptFor: scriptOf([rows]) }),
    });
    const seat = "capture-history";
    unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
    unwrap(await daemon.host.write({ seat, bytes: "produce" }));
    const captured = unwrap(await daemon.host.call("capture", { args: { seat }, read: readCaptureResult }));
    expect(captured.text).toContain("history-0\n");
    expect(captured.text).toContain(`history-${CAPTURE_TEST_ROWS - 1}\n`);
    const frame = unwrap(await daemon.host.readScreen(seat));
    expect("frame" in frame && frame.frame.includes("history-0\n")).toBe(false);
    const out: string[] = [];
    const code = await runSeatd({
      argv: ["--json", "capture", seat, "--lines", "8"],
      environment: {
        env: Object.fromEntries([
          ["SEATD_ROOT", daemon.home.rootDir],
          ["HOME", daemon.home.rootDir],
        ]),
        cwd: daemon.home.rootDir,
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): void => {
            throw new Error(line);
          },
        },
        readStdin: async () => "",
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      ok: true,
      command: "capture",
      result: { isTruncated: true },
    });
  });
});
