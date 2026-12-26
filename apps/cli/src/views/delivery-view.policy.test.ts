import { describe, expect, test } from "bun:test";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import { deliveryRowWire } from "../cli/wire-json.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { deliveryBlock } from "./delivery-view.policy.ts";
import { queuedBlock } from "./message-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const NOW = 180_600_000;
const QUEUED_AT = 180_480_000;
const CHANGED_AT = 180_595_000;
const OFF_LADDER_END = 6;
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
  waitsFor: "unknown",
};

function linesOf(delivery: DeliveryStatusResult): string[] {
  return deliveryBlock(delivery, { look: WIDE, now: NOW }).map(plainText);
}

test("the queue receipt names the same message and seat shown by delivery status", () => {
  const receipt = queuedBlock({
    seat: row.recipient,
    result: { messageId: row.messageId, state: "queued" },
    look: WIDE,
  });
  expect(receipt.map(plainText)).toEqual([
    "✓ accepted a message for b; not delivered yet",
    "  message  m1",
    "  state    queued",
    "  verdict  seatd delivery-status m1",
  ]);
  expect(linesOf({ ...row, state: "queued" })[1]).toBe("  ▶ queued        queued 2m ago, changed 5s ago");
  expect(linesOf(row)).toEqual([
    "message m1",
    "  ● queued        queued 2m ago",
    "  ● actuating",
    "  ▶ actuated      changed 5s ago",
    "  ○ confirmed",
    "  attempts    1",
    "  means       typed and entered; the seat's transcript does not show it yet (a busy program keeps it in its own queue)",
    "  last check  no-new-match",
    "  from        host",
    "  to          b",
    "  text        host: hi",
  ]);
});

test("off-ladder outcomes mark actuation only for unverifiable delivery and give failures a reason", () => {
  const failure: DeliveryStatusResult = {
    ...row,
    state: "failed",
    enqueuedAt: NOW - AGO.days,
    updatedAt: NOW - AGO.seconds,
    failureReason: "draft in the input box: nothing pasted",
    lastCheck: undefined,
  };
  const uncertain: DeliveryStatusResult = {
    ...row,
    state: "unverifiable",
    updatedAt: NOW + AGO.seconds,
    lastCheck: "transcript-unreadable",
  };
  const failed = linesOf(failure);
  const unverified = linesOf(uncertain);
  expect(deliveryRowWire(failure)).toEqual({
    ...failure,
    idempotencyKey: null,
    failureKind: null,
    waitsFor: null,
    baselineBytes: null,
    failureReason: "draft in the input box: nothing pasted",
    lastCheck: null,
  });
  expect(deliveryRowWire(uncertain)).toEqual({
    ...uncertain,
    idempotencyKey: null,
    failureKind: null,
    waitsFor: null,
    baselineBytes: null,
    lastCheck: "transcript-unreadable",
    failureReason: null,
  });
  expect(failed.slice(1, OFF_LADDER_END)).toEqual([
    "  ● queued        queued 2d ago",
    "  ○ actuating",
    "  ○ actuated",
    "  ○ confirmed",
    "  ▶ failed        changed 3s ago",
  ]);
  expect(unverified.slice(1, OFF_LADDER_END)).toEqual([
    "  ● queued        queued 2m ago",
    "  ● actuating",
    "  ● actuated",
    "  ○ confirmed",
    "  ▶ unverifiable  changed 0s ago",
  ]);
  expect(failed).toContain("  reason    draft in the input box: nothing pasted");
  expect(failed.join("\n")).not.toContain("last check");
  expect(unverified.join("\n")).not.toContain("reason");
});

const FAILED_FACTS = 4;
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
