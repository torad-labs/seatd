import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import {
  type AttachChild,
  cleanUpAttach,
  driveResize,
  finishAttach,
  spawnAttach,
  waitForSubstring,
  writeToChild,
} from "./_attach-child.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import { createRecording, type Recording } from "./_recorded-process.ts";

const ATTACH_FLOW_TIMEOUT_MS = 30_000;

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

/** The two modes, which follow different code, and the size each one's terminal is resized to. */
const MODES = [
  // A raw attach sets the seat's PTY to the terminal's size.
  { mode: "raw", flag: "--raw", resized: { cols: 100, rows: 30 } },
  // A terminal larger than the canonical 80x24 grows the seat's grid, and its PTY with it.
  { mode: "viewport", flag: "--safe", resized: { cols: 120, rows: 40 } },
] as const;

describe("a seat attached by seatd-attach", () => {
  for (const { mode, flag, resized } of MODES) {
    test(
      `${mode} mode (${flag}) types, sees output, resizes and detaches with exit 0`,
      async () => {
        const seat = `attach-${mode}`;
        const { daemon, recording, attachHandle } = await startAttachedSeat({
          seat,
          mode,
          script: [`${mode}-seen-1\r\n`, `${mode}-after-resize\r\n`],
        });

        // The child's stdin is a pipe, which holds what is written until the child reads it.
        await writeToChild(attachHandle, `hello ${mode}\n`);
        const sawFirst = await waitForSubstring(() => attachHandle.stdoutText, `${mode}-seen-1`, { daemon });
        expect(sawFirst, attachHandle.stderrText).toBe(true);

        await driveResize({ attach: attachHandle, size: resized, seat, recording, daemon });
        expect(recording.resizesOf(seat)).toContainEqual(resized);

        await writeToChild(attachHandle, "again\n");
        const sawAfterResize = await waitForSubstring(() => attachHandle.stdoutText, `${mode}-after-resize`, {
          daemon,
        });
        expect(sawAfterResize).toBe(true);
        // The keys reach the seat as typed.
        expect(recording.typedInto(seat).join("")).toBe(`hello ${mode}\nagain\n`);

        expect(await finishAttach(attachHandle)).toBe(0);
      },
      ATTACH_FLOW_TIMEOUT_MS,
    );
  }
});

test("two viewers of one seat both see the output of one write", async () => {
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
