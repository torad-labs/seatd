import { expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import { readDeliveryStatusResult, readSendMessageResult } from "./verb-results-messaging.ts";

const identity = {
  messageId: "m-1",
  sender: "host",
  recipient: "builder-a",
  text: "host: hello there",
  normalizedHash: "abc123",
  state: "actuated",
  attempts: 1,
  priorMatches: 0,
  enqueuedAt: 1_760_700_000_000,
  updatedAt: 1_760_700_001_000,
};

const row = {
  ...identity,
  idempotencyKey: null,
  failureReason: null,
  baselineBytes: null,
  lastCheck: null,
} as const;
const decoded = {
  ...identity,
  idempotencyKey: undefined,
  failureReason: undefined,
  baselineBytes: undefined,
  lastCheck: undefined,
  route: "unknown",
  failureKind: "unknown",
  waitsFor: "unknown",
} as const;

test("send and status agree on every documented state, including idempotent repeats", () => {
  for (const state of ["queued", "actuating", "actuated", "confirmed", "unverifiable", "failed"]) {
    const receipt = { messageId: row.messageId, state };
    expect<unknown>(readSendMessageResult(receipt)).toEqual(accepts(receipt));
    expect<unknown>(readDeliveryStatusResult({ ...row, state })).toEqual(accepts({ ...decoded, state }));
  }
});

test("nullable receipt fields still require a column and the correct type", () => {
  expect(
    requiredFieldViolations(
      readSendMessageResult,
      { messageId: row.messageId, state: row.state },
      { enumerated: ["state"] },
    ),
  ).toEqual([]);
  expect(
    requiredFieldViolations(readDeliveryStatusResult, row, { enumerated: ["state", "lastCheck"] }),
  ).toEqual([]);

  for (const key of ["idempotencyKey", "failureReason", "baselineBytes"]) {
    expect<unknown>(readDeliveryStatusResult({ ...row, [key]: false })).toEqual(
      refusal(`reply has no ${key}`),
    );
  }
  expect<unknown>(readDeliveryStatusResult({ ...row, baselineBytes: "2048" })).toEqual(
    refusal("reply has no baselineBytes"),
  );
});

test("progress and failure details round-trip; private driver columns stay out", () => {
  for (const lastCheck of ["no-new-match", "claims-unreadable"]) {
    const failed = {
      ...identity,
      lastCheck,
      state: "failed",
      failureReason: "modal-held",
      baselineBytes: 2048,
      idempotencyKey: "k-1",
    };
    expect<unknown>(
      readDeliveryStatusResult({ ...failed, screenHash: 77, actuatedAt: 1_760_700_000_500 }),
    ).toEqual(accepts({ ...failed, route: "unknown", failureKind: "unknown", waitsFor: "unknown" }));
  }
});

test("future states and checks survive as unknown, but nonstrings are malformed", () => {
  expect<unknown>(
    readDeliveryStatusResult({ ...row, state: "cancelled", lastCheck: "new", cancelledBy: "host" }),
  ).toEqual(accepts({ ...decoded, state: "unknown", lastCheck: "unknown" }));
  for (const key of ["state", "lastCheck"]) {
    expect<unknown>(readDeliveryStatusResult({ ...row, [key]: 3 })).toEqual(
      refusal(`reply has no valid ${key}`),
    );
  }
});

test("route and failure kind are independent and tolerate old and future senders", () => {
  for (const [route, failureKind, expectedRoute, expectedKind] of [
    ["channel", "draft-in-input", "channel", "draft-in-input"],
    ["terminal", null, "terminal", "unknown"],
    [null, "screen-holds-text", "unknown", "screen-holds-text"],
    ["terminal", "launcher-not-asking", "terminal", "launcher-not-asking"],
    ["pipe", "withdrawn", "pipe", "withdrawn"],
    ["carrier pigeon", "lost in flight", "unknown", "unknown"],
  ] as const) {
    expect<unknown>(readDeliveryStatusResult({ ...row, route, failureKind })).toEqual(
      accepts({ ...decoded, route: expectedRoute, failureKind: expectedKind }),
    );
  }
});
