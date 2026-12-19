import { describe, expect, test } from "bun:test";
import { accepts, type Row, refusal, runRows, without } from "./_verb-result-rows.ts";
import { readDeliveryStatusResult, readSendMessageResult } from "./verb-results-messaging.ts";

const deliveryRow = {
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
  idempotencyKey: null,
  failureReason: null,
  baselineBytes: null,
  lastCheck: null,
};
const deliveryRead = {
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
  idempotencyKey: undefined,
  failureReason: undefined,
  baselineBytes: undefined,
  lastCheck: undefined,
  route: "unknown",
  failureKind: "unknown",
};

/** Why a row without `column` is refused: `lastCheck` is one of a closed set, the others are plain fields. */
function missingColumnReason(column: string): string {
  if (column === "lastCheck") {
    return "reply has no valid lastCheck";
  }
  return `reply has no ${column}`;
}

const deliveryRows: readonly Row[] = [
  {
    name: "a row whose unset columns arrive as null, as the daemon sends every column",
    result: deliveryRow,
    expected: accepts(deliveryRead),
  },
  {
    name: "the optional columns are carried when present",
    result: {
      ...deliveryRow,
      idempotencyKey: "k-1",
      baselineBytes: 2048,
      state: "failed",
      failureReason: "modal-held",
    },
    expected: accepts({
      ...deliveryRead,
      idempotencyKey: "k-1",
      baselineBytes: 2048,
      state: "failed",
      failureReason: "modal-held",
    }),
  },
  ...(["idempotencyKey", "failureReason", "baselineBytes", "lastCheck"] as const).map((column) => ({
    name: `a row with no ${column} at all, which the daemon always sends, if only as null`,
    result: without(deliveryRow, column),
    expected: refusal(missingColumnReason(column)),
  })),
  {
    name: "an idempotency key that is not a string is not read as no key",
    result: { ...deliveryRow, idempotencyKey: 7 },
    expected: refusal("reply has no idempotencyKey"),
  },
  {
    name: "a failure reason that is not a string is not read as no reason",
    result: { ...deliveryRow, failureReason: false },
    expected: refusal("reply has no failureReason"),
  },
  {
    name: "a baseline that is not a number is not read as no baseline",
    result: { ...deliveryRow, baselineBytes: "2048" },
    expected: refusal("reply has no baselineBytes"),
  },
  {
    name: "a driver-state column the document does not list is left behind",
    result: { ...deliveryRow, screenHash: 77, actuatedAt: 1_760_700_000_500 },
    expected: accepts(deliveryRead),
  },
  ...(["transcript-missing", "transcript-unreadable", "no-new-match", "claims-unreadable"] as const).map(
    (lastCheck) => ({
      name: `the last confirmation check ${lastCheck} is carried`,
      result: { ...deliveryRow, lastCheck },
      expected: accepts({ ...deliveryRead, lastCheck }),
    }),
  ),
  {
    name: "the route and the kind of a failure that sent no key are carried",
    result: { ...deliveryRow, route: "channel", failureKind: "draft-in-input" },
    expected: accepts({ ...deliveryRead, route: "channel", failureKind: "draft-in-input" }),
  },
  {
    name: "a row that did not fail this way sends a null kind, which names none",
    result: { ...deliveryRow, route: "terminal", failureKind: null },
    expected: accepts({ ...deliveryRead, route: "terminal", failureKind: "unknown" }),
  },
  {
    name: "a null route, as for a seat that is not running, says nothing of how the message travelled",
    result: { ...deliveryRow, route: null, failureKind: "screen-holds-text" },
    expected: accepts({ ...deliveryRead, route: "unknown", failureKind: "screen-holds-text" }),
  },
  {
    name: "a launcher-not-asking refusal kind is carried as itself",
    result: { ...deliveryRow, route: "terminal", failureKind: "launcher-not-asking" },
    expected: accepts({ ...deliveryRead, route: "terminal", failureKind: "launcher-not-asking" }),
  },
  {
    name: "a route or a kind this build does not know reads as unknown",
    result: { ...deliveryRow, route: "carrier pigeon", failureKind: "lost in flight" },
    expected: accepts({ ...deliveryRead, route: "unknown", failureKind: "unknown" }),
  },
  {
    name: "a last check this build does not know reads as unknown",
    result: { ...deliveryRow, lastCheck: "looked fine" },
    expected: accepts({ ...deliveryRead, lastCheck: "unknown" }),
  },
  {
    name: "a last check that is not a string is a reply this build cannot read",
    result: { ...deliveryRow, lastCheck: 3 },
    expected: refusal("reply has no valid lastCheck"),
  },
  {
    name: "a row with no id",
    result: without(deliveryRow, "messageId"),
    expected: refusal("reply has no messageId"),
  },
  {
    name: "a row with a state this build does not know reads as unknown",
    result: { ...deliveryRow, state: "lost" },
    expected: accepts({ ...deliveryRead, state: "unknown" }),
  },
  {
    name: "a row with an extra field and a state and a last check no build knows reads whole, as unknown",
    result: { ...deliveryRow, state: "cancelled", lastCheck: "looked fine", cancelledBy: "host" },
    expected: accepts({ ...deliveryRead, state: "unknown", lastCheck: "unknown" }),
  },
  {
    name: "a row whose state is not a string is a reply this build cannot read",
    result: { ...deliveryRow, state: 4 },
    expected: refusal("reply has no valid state"),
  },
  {
    name: "a row with no state at all",
    result: without(deliveryRow, "state"),
    expected: refusal("reply has no valid state"),
  },
  {
    name: "a row with no attempt count",
    result: without(deliveryRow, "attempts"),
    expected: refusal("reply has no attempts"),
  },
  {
    name: "a row with no enqueue time",
    result: without(deliveryRow, "enqueuedAt"),
    expected: refusal("reply has no enqueuedAt"),
  },
  {
    name: "a row whose text is not a string",
    result: { ...deliveryRow, text: 7 },
    expected: refusal("reply has no text"),
  },
];

describe("sendMessage", () => {
  runRows(readSendMessageResult, [
    {
      name: "an accepted message is queued",
      result: { messageId: "m-1", state: "queued" },
      expected: accepts({ messageId: "m-1", state: "queued" }),
    },
    {
      name: "an idempotent repeat answers with the first message's current state",
      result: { messageId: "m-1", state: "confirmed" },
      expected: accepts({ messageId: "m-1", state: "confirmed" }),
    },
    { name: "a reply with no id", result: { state: "queued" }, expected: refusal("reply has no messageId") },
    {
      name: "a reply with no state",
      result: { messageId: "m-1" },
      expected: refusal("reply has no valid state"),
    },
    {
      name: "a state this build has never heard of reads as unknown, never as a string no caller handles",
      result: { messageId: "m-1", state: "delivered" },
      expected: accepts({ messageId: "m-1", state: "unknown" }),
    },
    {
      name: "an extra field and a state no build knows read whole",
      result: { messageId: "m-1", state: "delivered", queuePosition: 3 },
      expected: accepts({ messageId: "m-1", state: "unknown" }),
    },
    {
      name: "a state that is not a string is a reply this build cannot read",
      result: { messageId: "m-1", state: false },
      expected: refusal("reply has no valid state"),
    },
  ]);

  for (const state of ["queued", "actuating", "actuated", "confirmed", "unverifiable", "failed"]) {
    test(`the ${state} state reads`, () => {
      expect<unknown>(readSendMessageResult({ messageId: "m-1", state })).toEqual(
        accepts({ messageId: "m-1", state }),
      );
    });
  }
});

describe("deliveryStatus", () => {
  runRows(readDeliveryStatusResult, deliveryRows);
});
