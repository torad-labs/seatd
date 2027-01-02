import { expect, test } from "bun:test";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * The quiet model (`_acp-session-quiet-model.ts`) over the sessions in which `agy` holds a person's message unread:
 * let go of at a Stop and given again, or lost with an `agy` that exits. Each is a sequence the model found, checked
 * on every run whatever the generator draws, as in `acp-session-model-quiet.service.test.ts`.
 */

/**
 * A message steered in that `agy` stops holding unread, given again as the next turn, which `agy` stops holding it
 * unread once more: that turn has no result, so Desktop's turn stays open while the message is given a third time.
 */
const A_HELD_MESSAGE_LET_GO_TWICE: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "user" },
  { kind: "finish", end: "cancelled" },
  { kind: "finish", end: "cancelled" },
];

/** `agy` exits before reading the turn's message, and the next, resuming the conversation, is given it again. */
const AN_EXIT_BEFORE_THE_READ: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "exit" },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
];

test.each([
  ["", true],
  [", with no transcript watched", false],
])(
  "a message agy lets go of unread twice (seed 968033591, shrunk)%s: every invariant holds",
  async (_name, hasTranscript) => {
    const found = await runQuietModel(A_HELD_MESSAGE_LET_GO_TWICE, hasTranscript);
    expect(found.broken).toEqual([]);
  },
);

test("agy exits before reading the turn's message (seed -633424922, shrunk): every invariant holds", async () => {
  const found = await runQuietModel(AN_EXIT_BEFORE_THE_READ);
  expect(found.broken).toEqual([]);
});
