import { describe, expect, test } from "bun:test";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { agoText } from "./age-text.policy.ts";
import { deliveryBlock } from "./delivery-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const NOW = 600_000;
/** How long before NOW the message was queued, and when it last changed. */
const QUEUED_AT = 480_000;
const CHANGED_AT = 595_000;
/** The lines of the ladder after the message's own line: four rungs, and a state off it. */
const LADDER_END = 5;
const OFF_LADDER_END = 6;
/** The facts a failed message leads with: its attempts, the reason, what that means and the next step. */
const FAILED_FACTS = 4;
const AGO = { seconds: 3000, days: 172_800_000 } as const;

const row: DeliveryStatusResult = {
  messageId: "m1",
  sender: "host",
  recipient: "b",
  text: "host: hi",
  normalizedHash: "abc",
  idempotencyKey: undefined,
  state: "actuated",
  attempts: 1,
  failureReason: undefined,
  baselineBytes: undefined,
  priorMatches: 0,
  enqueuedAt: QUEUED_AT,
  updatedAt: CHANGED_AT,
  lastCheck: "no-new-match",
  route: "terminal",
  failureKind: "unknown",
};

function linesOf(delivery: DeliveryStatusResult): string[] {
  return deliveryBlock(delivery, { look: WIDE, now: NOW }).map(plainText);
}

describe("deliveryStatus", () => {
  test("the ladder in order, the rungs passed, the one it is in marked, and when it was queued and changed", () => {
    expect(linesOf(row).slice(0, LADDER_END)).toEqual([
      "message m1",
      "  ● queued        queued 2m ago",
      "  ● actuating",
      "  ▶ actuated      changed 5s ago",
      "  ○ confirmed",
    ]);
  });

  test("attempts, what the state means, the last check, and who sent what to whom", () => {
    expect(linesOf(row).slice(LADDER_END)).toEqual([
      "  attempts    1",
      "  means       typed and entered; the seat's transcript does not show it yet (a busy program keeps it in its own queue)",
      "  last check  no-new-match",
      "  from        host",
      "  to          b",
      "  text        host: hi",
    ]);
  });

  test("a message that failed is marked after the ladder, with why it failed", () => {
    const lines = linesOf({
      ...row,
      state: "failed",
      failureReason: "draft in the input box: nothing pasted",
      lastCheck: undefined,
    });
    expect(lines.slice(1, OFF_LADDER_END)).toEqual([
      "  ● queued        queued 2m ago",
      "  ○ actuating",
      "  ○ actuated",
      "  ○ confirmed",
      "  ▶ failed        changed 5s ago",
    ]);
    expect(lines).toContain("  reason    draft in the input box: nothing pasted");
  });

  test("an unverifiable message was actuated, so the ladder shows it passed that far", () => {
    expect(linesOf({ ...row, state: "unverifiable" }).slice(1, OFF_LADDER_END)).toEqual([
      "  ● queued        queued 2m ago",
      "  ● actuating",
      "  ● actuated",
      "  ○ confirmed",
      "  ▶ unverifiable  changed 5s ago",
    ]);
  });

  test("a message still queued shows both times on its one rung", () => {
    expect(linesOf({ ...row, state: "queued" })[1]).toBe("  ▶ queued        queued 2m ago, changed 5s ago");
  });
});

describe("deliveryStatus for a message a draft stopped", () => {
  test("a message that failed on a draft says the draft was left alone and how to look at it", () => {
    const lines = linesOf({
      ...row,
      state: "failed",
      attempts: 0,
      failureReason: "draft in the input box: nothing pasted",
      failureKind: "draft-in-input",
      lastCheck: undefined,
    });
    expect(lines.slice(OFF_LADDER_END, OFF_LADDER_END + FAILED_FACTS)).toEqual([
      "  attempts  0",
      "  reason    draft in the input box: nothing pasted",
      "  means     nothing was typed: the seat's input held text when the wait for it began and still held text when it ended, and that text was left as it is",
      "  next      seatd submit-draft b shows that text and presses nothing; send again once the input is empty",
    ]);
  });
});

describe("an age", () => {
  test("is said in its largest whole unit, and a time ahead of the clock is no time ago", () => {
    expect(agoText({ at: 0, now: AGO.seconds })).toBe("3s ago");
    expect(agoText({ at: 0, now: AGO.days })).toBe("2d ago");
    expect(agoText({ at: NOW, now: 0 })).toBe("0s ago");
  });
});
