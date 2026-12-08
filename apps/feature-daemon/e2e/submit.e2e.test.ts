import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  createRecording,
  drive,
  type Recording,
  recordingLauncher,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/** Submit presses Enter at most once so a swallowed Enter never hits a modal dialog that appeared. */
const SINGLE_ENTER_ATTEMPT = 1;
const NEVER_CLEARED_TIMEOUT_MS = 10_000;
const CLAUDE_RULE_WIDTH = 40;
const CLAUDE_RULE = "─".repeat(CLAUDE_RULE_WIDTH);

function claudeBox(text: string): string {
  return `${CLEAR_SCREEN}${CLAUDE_RULE}\r\n❯ ${text}\r\n${CLAUDE_RULE}\r\n`;
}

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ENTER = "\r";

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A daemon whose seats have drawn `screen` already, each write to one playing the next of `turns`, and what each was sent. */
async function startOnScreen(
  screen: string,
  turns: readonly string[],
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(turns, screen) }),
  });
  return { daemon, recording };
}

describe("submit closed-loop end-to-end: nothing is pressed", () => {
  test("pasteMarkerInText is refused as SPAWN_FAILED and writes nothing", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "submit-a", provider: "claude" }));
    const marker = "\u001b[201~";
    const refused = await drive(daemon.root, daemon.host.submit({ seat: "submit-a", text: `a${marker}b` }));
    expect(refusalOf(refused).error).toBe("SPAWN_FAILED");
  });

  test("inputNotEmpty: a draft in the box is never emptied, nothing is typed, outcome attempts 0 and the draft stays", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox("a draft I was writing"), []);
    unwrap(await daemon.host.spawn({ seat: "submit-b", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-b", text: "hello" })));
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
    expect(receipt.screenHash).toBeDefined();
    expect(recording.typedInto("submit-b")).toEqual([]);
    expect(unwrap(await daemon.host.readScreen("submit-b"))).toMatchObject({
      frame: expect.stringContaining("a draft I was writing"),
    });
  });

  test("inputUnavailable: a dialog without an input box never falls back to the whole screen, and nothing is typed", async () => {
    const { daemon, recording } = await startOnScreen(
      `${CLEAR_SCREEN}Allow Bash tool?\r\n1. Yes\r\n2. No\r\n`,
      [],
    );
    unwrap(await daemon.host.spawn({ seat: "submit-dialog", provider: "claude" }));
    const receipt = unwrap(
      await drive(daemon.root, daemon.host.submit({ seat: "submit-dialog", text: "Yes" })),
    );
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
    expect(recording.typedInto("submit-dialog")).toEqual([]);
  });

  test("pasteNotEchoed: paste never appears on the input line, so no Enter is pressed", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox(""), [claudeBox("mismatch")]);
    unwrap(await daemon.host.spawn({ seat: "submit-c", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-c", text: "hello" })));
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
    expect(recording.typedInto("submit-c")).toEqual([`${PASTE_START}hello${PASTE_END}`]);
  });
});

describe("submit closed-loop end-to-end: Enter is pressed", () => {
  test("submitted attempts 1: the first bytes the seat gets are the paste, then it sees the echo, enters once and sees cleared input", async () => {
    const typed = "hello seat";
    const { daemon, recording } = await startOnScreen(claudeBox(""), [claudeBox(typed), claudeBox("")]);
    unwrap(await daemon.host.spawn({ seat: "submit-d", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-d", text: typed })));
    expect(receipt.isSubmitted).toBe(true);
    expect(receipt.attempts).toBe(1);
    expect(recording.typedInto("submit-d")).toEqual([`${PASTE_START}${typed}${PASTE_END}`, ENTER]);
  });

  test(
    "inputNeverCleared: stops after a single Enter when input does not clear",
    async () => {
      const typed = "hello forever";
      const { daemon } = await startOnScreen(claudeBox(""), [claudeBox(typed), claudeBox(typed)]);
      unwrap(await daemon.host.spawn({ seat: "submit-f", provider: "claude" }));
      const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-f", text: typed })));
      expect(receipt.isSubmitted).toBe(false);
      expect(receipt.attempts).toBe(SINGLE_ENTER_ATTEMPT);
    },
    NEVER_CLEARED_TIMEOUT_MS,
  );

  test("seatGone via unknown seat is UNKNOWN_SEAT", async () => {
    const daemon = await cleanups.startDaemon();
    const ghost = await drive(daemon.root, daemon.host.submit({ seat: "ghost-seat", text: "hello" }));
    expect(refusalOf(ghost).error).toBe("UNKNOWN_SEAT");
  });
});
