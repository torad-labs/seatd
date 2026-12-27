import type { TurnItem, TurnSeamFacts } from "#features/messaging/turn-inbox.types.ts";
import { isJsonRecord, type JsonShape, type JsonShapeRule, keepsShape } from "#kernel/json-shape.ts";

// Writes and reads back the JSON cells of a `turn_inbox` row: its answers, its seam and its item. The repository wrote
// each from a value of its type, so a cell that is not one is a row it did not write, and reading fails loudly rather
// than hand the queue facts nobody stored. A key a cell has beyond its shape is kept.

/** The item of a message that is over, as `NO_TURN_ITEM` is: the adapter takes no value from features. */
const NO_ITEM: TurnItem = { text: "", attachments: [] };

const OPTIONAL_AT: JsonShapeRule = { type: "number", isOptional: true };

const TERMINAL_SHAPE: JsonShape = {
  kind: { oneOf: ["terminal"] },
  nowOrder: { type: "number" },
  isInterrupted: { type: "boolean" },
  typedPieces: { type: "number" },
  attempts: { type: "number" },
  typingAt: OPTIONAL_AT,
  enterAt: OPTIONAL_AT,
  watchFrom: OPTIONAL_AT,
  boxClearedAt: OPTIONAL_AT,
};

const PIPE_SHAPE: JsonShape = {
  kind: { oneOf: ["pipe"] },
  uuid: { type: "string" },
  target: {
    shape: {
      childId: { type: "string", isOptional: true },
      cancelScope: { type: "string", isOptional: true },
    },
    isOptional: true,
  },
  phase: { oneOf: ["waiting", "sending", "inSession", "cancelling", "done"] },
  isNow: { type: "boolean" },
  isProgram: { type: "boolean", isOptional: true },
  mark: {
    shape: { path: { type: "string", isOptional: true }, offset: { type: "number" } },
    isOptional: true,
  },
  write: { oneOf: ["none", "handed", "written", "unconfirmed"] },
  cancel: {
    shape: { intent: { oneOf: ["cancel", "now"] }, isWritten: { type: "boolean" }, judgeAt: OPTIONAL_AT },
    isOptional: true,
  },
};

const ITEM_SHAPE: JsonShape = {
  text: { type: "string" },
  attachments: { listOf: { path: { type: "string" }, name: { type: "string", isOptional: true } } },
};

function isSeamFacts(value: unknown): value is TurnSeamFacts {
  return keepsShape(value, TERMINAL_SHAPE) || keepsShape(value, PIPE_SHAPE);
}

function isItem(value: unknown): value is TurnItem {
  return keepsShape(value, ITEM_SHAPE);
}

function parseCell(cell: string, what: { readonly messageId: string; readonly column: string }): unknown {
  try {
    return JSON.parse(cell);
  } catch (error) {
    throw new Error(`turn message ${what.messageId} has ${what.column} that are not valid JSON`, {
      cause: error,
    });
  }
}

/**
 * The `answers` cell for a message's answers, each the JSON text of one answer as it was written: a JSON list of
 * those objects. Throws, before anything is written, when an answer is not one JSON object's text.
 */
export function answersCellOf(answers: readonly string[], messageId: string): string {
  const objects = answers.map((answer) => parseCell(answer, { messageId, column: "answers" }));
  if (!objects.every(isJsonRecord)) {
    throw new Error(`turn message ${messageId} has an answer that is not one JSON object`);
  }
  return JSON.stringify(objects);
}

/** The `answers` cell read back: each answer's JSON text, oldest first. */
export function readAnswersCell(cell: string, messageId: string): readonly string[] {
  const parsed = parseCell(cell, { messageId, column: "answers" });
  if (!(Array.isArray(parsed) && parsed.every(isJsonRecord))) {
    throw new Error(`turn message ${messageId} has answers that are not a list of JSON objects`);
  }
  return parsed.map((answer) => JSON.stringify(answer));
}

/** The `seam` cell: a terminal seat's facts or a pipe seat's. */
export function readSeamCell(cell: string, messageId: string): TurnSeamFacts {
  const parsed = parseCell(cell, { messageId, column: "seam facts" });
  if (!isSeamFacts(parsed)) {
    throw new Error(`turn message ${messageId} has seam facts of neither seam`);
  }
  return parsed;
}

/** The `item` cell: his words and files while the message is not over, and `{}` once it is. */
export function readItemCell(
  cell: string,
  what: { readonly messageId: string; readonly isOver: boolean },
): TurnItem {
  const parsed = parseCell(cell, { messageId: what.messageId, column: "item fields" });
  if (what.isOver) {
    if (!isJsonRecord(parsed) || Object.keys(parsed).length > 0) {
      throw new Error(`turn message ${what.messageId} is over and still holds its item`);
    }
    return NO_ITEM;
  }
  if (!isItem(parsed)) {
    throw new Error(`turn message ${what.messageId} has an item that is not his words and files`);
  }
  return parsed;
}
