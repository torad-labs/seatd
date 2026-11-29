import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import { isJsonRecord, type JsonShape, type JsonShapeRule, keepsShape } from "#kernel/json-shape.ts";
import type { StoredAnswer } from "./turn-inbox.types.ts";

// The turn inbox stores each answer as the JSON text it was written as (`StoredAnswer`), and the queues answer on the
// wire in `InboxMessageAnswer`. This maps one to the other where the protocol may be imported, so the store's types
// stay pure (35-durable-turn-inbox.md section 3.1: `answers` holds every answer so far, as it was written).

const ID: JsonShapeRule = { type: "string" };
const REASON: JsonShapeRule = { type: "string" };
const DETAIL: JsonShapeRule = { type: "string", isOptional: true };

/** The fields each receipt of a message answer carries (`InboxMessageAnswer`, packages/protocol/src/inbox.ts). */
const ANSWER_SHAPES: Readonly<Record<InboxMessageAnswer["receipt"], JsonShape>> = {
  accepted: { id: ID, ahead: { type: "number" }, from: { type: "string" } },
  held: { id: ID, reason: REASON, since: { type: "string" }, detail: DETAIL },
  entering: { id: ID },
  entered: { id: ID, seatWasIdle: { type: "boolean", isOptional: true } },
  settled: { id: ID },
  unconfirmed: { id: ID, reason: REASON, detail: DETAIL },
  uncertain: { id: ID, reason: REASON, detail: DETAIL },
  returned: { id: ID },
  "handled-at-desk": { id: ID },
  cancelled: { id: ID, left: { oneOf: ["none", "box", "dropped"] }, detail: DETAIL },
  refused: { id: { type: "string", isOptional: true }, reason: REASON, detail: DETAIL },
};

function isAnswerReceipt(value: unknown): value is InboxMessageAnswer["receipt"] {
  return typeof value === "string" && Object.hasOwn(ANSWER_SHAPES, value);
}

function isMessageAnswer(value: unknown): value is InboxMessageAnswer {
  if (!(isJsonRecord(value) && isAnswerReceipt(value.receipt))) {
    return false;
  }
  return keepsShape(value, ANSWER_SHAPES[value.receipt]);
}

/** An answer as the store keeps it: its JSON, with every undefined field left out, as the wire writes it. */
export function storedAnswerOf(answer: InboxMessageAnswer): StoredAnswer {
  return JSON.stringify(answer);
}

/**
 * A stored answer as the wire's answer again. A field a later revision added is kept (section 6.1). A text that is
 * not a message answer is one this daemon never stored, and it throws rather than replay it.
 */
export function answerOf(stored: StoredAnswer): InboxMessageAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch (error) {
    throw new Error("a stored turn answer is not valid JSON", { cause: error });
  }
  if (!isMessageAnswer(parsed)) {
    throw new Error("a stored turn answer is not a message answer");
  }
  return parsed;
}
