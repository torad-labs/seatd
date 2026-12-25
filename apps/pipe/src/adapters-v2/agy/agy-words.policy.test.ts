import { expect, test } from "bun:test";
import { wordOf } from "./agy-words.policy.ts";

/* The messages below have the shape `agy` 1.6.4 was seen to keep them in. */

const CONVERSATION = "11111111-2222-4333-8444-555555555555";
const SUBAGENT = "66666666-7777-4888-9999-000000000000";
const TASK = `${CONVERSATION}/task-3`;

function messageOf(sender: string, content: string): string {
  return JSON.stringify({ id: "word", recipient: CONVERSATION, sender, content });
}

test.each([
  [
    "a task's end",
    messageOf(TASK, `Task id "${TASK}" finished with result:\nCommand exited with code 0.`),
    TASK,
  ],
  ["a subagent's report", messageOf(SUBAGENT, "The parser is fixed."), SUBAGENT],
  [
    "a subagent that ended without one",
    messageOf(
      "system",
      `Subagent ${SUBAGENT} has gone idle. This was the subagent's most recent response:\nwalrus`,
    ),
    SUBAGENT,
  ],
])("%s is a word of the one it is about", (_what, text, name) => {
  expect(wordOf(text)).toEqual({ id: "word", name });
});

test.each([
  ["what a task says while it runs", messageOf(TASK, "The task is still running.")],
  [
    "the person's message, which has no content",
    JSON.stringify({ id: "word", sender: "user", stepPayload: "" }),
  ],
  ["a file that is not whole yet", '{"id":"word","sen'],
])("%s is no word of an end", (_what, text) => {
  expect(wordOf(text)).toBeUndefined();
});
