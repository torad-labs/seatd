import { expect, test } from "bun:test";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import {
  A_REPLY_AFTER_A_QUEUED_TURN,
  A_REPLY_AFTER_A_STEP_CLEARED_THE_RECORD,
  A_REPLY_OF_OTHER_WORDS,
  A_REPLY_OF_WORDS_A_STEP_IN_THE_TURN_RECORDED,
  A_REPLY_THAT_REPEATS_A_DRAWN_REPLY,
  A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS,
  A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
} from "./_acp-session-quiet-steer-cases.ts";

/*
 * A message steered into a person's turn belongs to that turn: the words the turn said before it still await their
 * record once the turn ends, as they do with no steer (`acp-session-model-quiet.service.test.ts`).
 */

test("an own reply after the steer's read closes the open call even when its words repeat", async () => {
  const found = await runQuietModel([
    { kind: "user" },
    { kind: "say", word: 0 },
    { kind: "user" },
    { kind: "finish", end: "end_turn" },
    { kind: "update", update: "tool_call" },
    { kind: "read" },
    { kind: "say", word: 0 },
    { kind: "reply" },
    { kind: "quiet" },
  ]);
  const at = found.trace.findIndex((event) => event.kind === "ops_end");
  expect(found.broken).toEqual([]);
  expect(desktopViewOf(found.trace.slice(0, at)).told).toBe("idle");
});

test("agy sends no late copy of a reply its transcript wrote after agy answered the prompt (seed -1526934263, shrunk)", async () => {
  const found = await runQuietModel([
    { kind: "user" },
    { kind: "say", word: 0 },
    { kind: "read" },
    { kind: "user" },
    { kind: "finish", end: "cancelled" },
    { kind: "finish", end: "end_turn" },
    { kind: "read" },
    { kind: "reply" },
    { kind: "quiet" },
    { kind: "echo" },
  ]);
  expect(found.broken).toEqual([]);
});

test("a record of the ended turn's words cannot end agy's next turn", async () => {
  const repeats = [
    [
      "the words of an ended turn a message was steered into",
      A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
    ],
    ["a reply the ended turn drew from the transcript", A_REPLY_THAT_REPEATS_A_DRAWN_REPLY],
  ] as const;
  for (const [name, ops] of repeats) {
    const open = await runQuietModel(ops);
    const opsEnd = open.trace.findIndex((event) => event.kind === "ops_end");
    expect(open.broken, name).toEqual([]);
    expect(desktopViewOf(open.trace.slice(0, opsEnd)).told, name).toBe("running");
    const ended = await runQuietModel([...ops, { kind: "user" }]);
    expect(ended.broken, name).toEqual([]);
  }
});

test("a fresh reply ends the self-turn once quiet, including after an earlier repeat was accounted for", async () => {
  const fresh = [
    ["other words than an ended turn said", A_REPLY_OF_OTHER_WORDS],
    ["other words than an ended turn a message was steered into said", A_STEER_BEFORE_A_REPLY_OF_OTHER_WORDS],
    ["the words of an ended turn its own step recorded", A_REPLY_OF_WORDS_A_STEP_IN_THE_TURN_RECORDED],
    ["an ended turn's words, after a step of none read at rest", A_REPLY_AFTER_A_STEP_CLEARED_THE_RECORD],
    ["a turn's words, after a queued turn that began as it ended said others", A_REPLY_AFTER_A_QUEUED_TURN],
  ] as const;
  for (const [name, ops] of fresh) {
    const found = await runQuietModel(ops);
    const opsEnd = found.trace.findIndex((event) => event.kind === "ops_end");
    expect(found.broken, name).toEqual([]);
    expect(found.checked, name).toBeGreaterThan(0);
    expect(desktopViewOf(found.trace.slice(0, opsEnd)).told, name).toBe("idle");
  }
});
