import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { drive, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/** The most Enters a submit presses before it gives up on the input line clearing. */
const MAX_ENTER_ATTEMPTS = 3;
/** Three Enters, each waiting out the daemon's manual clock, take longer than the default limit. */
const NEVER_CLEARED_TIMEOUT_MS = 10_000;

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
      scriptFor: scriptOf(["stale input\r\n"]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-b", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-b", text: "hello" })));
    expect(receipt.isSubmitted).toBe(false);
    expect(receipt.attempts).toBe(0);
    expect(receipt.screenHash).toBeDefined();
  });

  test("pasteNotEchoed: paste never appears on the input line, so no Enter is pressed", async () => {
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([CLEAR_SCREEN, "mismatch\r\n"]),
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
      scriptFor: scriptOf([CLEAR_SCREEN, typed, CLEAR_SCREEN]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-d", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-d", text: typed })));
    expect(receipt.isSubmitted).toBe(true);
    expect(receipt.attempts).toBe(1);
  });

  test("submitted attempts 2: first Enter is swallowed, second Enter clears", async () => {
    const typed = "hello retry";
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([CLEAR_SCREEN, typed, typed, CLEAR_SCREEN]),
    });
    unwrap(await daemon.host.spawn({ seat: "submit-e", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-e", text: typed })));
    expect(receipt.isSubmitted).toBe(true);
    expect(receipt.attempts).toBe(2);
  });

  test(
    "inputNeverCleared: three Enters never clear the input, attempts 3",
    async () => {
      const typed = "hello forever";
      const daemon = await cleanups.startDaemon({
        scriptFor: scriptOf([CLEAR_SCREEN, typed, typed, typed, typed]),
      });
      unwrap(await daemon.host.spawn({ seat: "submit-f", provider: "claude" }));
      const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "submit-f", text: typed })));
      expect(receipt.isSubmitted).toBe(false);
      expect(receipt.attempts).toBe(MAX_ENTER_ATTEMPTS);
    },
    NEVER_CLEARED_TIMEOUT_MS,
  );

  test("seatGone via unknown seat is UNKNOWN_SEAT", async () => {
    const daemon = await cleanups.startDaemon();
    const ghost = await drive(daemon.root, daemon.host.submit({ seat: "ghost-seat", text: "hello" }));
    expect(refusalOf(ghost).error).toBe("UNKNOWN_SEAT");
  });
});
