import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { drive, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/** Submit presses Enter at most once so a swallowed Enter never hits a modal dialog that appeared. */
const SINGLE_ENTER_ATTEMPT = 1;
const NEVER_CLEARED_TIMEOUT_MS = 10_000;
const CLAUDE_RULE_WIDTH = 40;
const CLAUDE_RULE = "─".repeat(CLAUDE_RULE_WIDTH);

function claudeBox(text: string): string {
  return `${CLEAR_SCREEN}${CLAUDE_RULE}\r\n❯ ${text}\r\n${CLAUDE_RULE}\r\n`;
}

const cleanups = createCleanups();

afterEach(cleanups.runAll);

describe("submit closed-loop end-to-end: nothing is pressed", () => {
  test("pasteMarkerInText is refused as SPAWN_FAILED and writes nothing", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "submit-a", provider: "claude" }));
    const marker = "\u001b[201~";
    const refused = await drive(daemon.root, daemon.host.submit({ seat: "submit-a", text: `a${marker}b` }));
    expect(refusalOf(refused).error).toBe("SPAWN_FAILED");
  });

  test("clearNotObserved: leftover input never emptied, outcome clearNotObserved attempts 0", async () => {
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([claudeBox("stale input")]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-b", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-b", text: "hello" })));
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
    expect(receipt.screenHash).toBeDefined();
  });

  test("dialog without input box: never falls back to whole screen and presses nothing", async () => {
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([`${CLEAR_SCREEN}Allow Bash tool?\r\n1. Yes\r\n2. No\r\n`]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-dialog", provider: "claude" }));
    const receipt = unwrap(
      await drive(daemon.root, daemon.host.submit({ seat: "submit-dialog", text: "Yes" })),
    );
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
  });

  test("pasteNotEchoed: paste never appears on the input line, so no Enter is pressed", async () => {
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([claudeBox(""), claudeBox("mismatch")]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-c", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-c", text: "hello" })));
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
  });
});

describe("submit closed-loop end-to-end: Enter is pressed", () => {
  test("submitted attempts 1: clears, pastes, sees echo, enters once and sees cleared input", async () => {
    const typed = "hello seat";
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([claudeBox(""), claudeBox(typed), claudeBox("")]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-d", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-d", text: typed })));
    expect(receipt.isSubmitted).toBe(true);
    expect(receipt.attempts).toBe(1);
  });

  test(
    "inputNeverCleared: stops after a single Enter when input does not clear",
    async () => {
      const typed = "hello forever";
      const daemon = await cleanups.startDaemon({
        scriptFor: scriptOf([claudeBox(""), claudeBox(typed), claudeBox(typed)]),
      });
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
