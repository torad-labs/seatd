import { expect, test } from "bun:test";
import { isWordOf, wordOf } from "./agy-words.policy.ts";

/* The messages below have the shapes `agy` 1.6.4 was seen to keep them in. */

const CONVERSATION = "11111111-2222-4333-8444-555555555555";
const SUBAGENT = "66666666-7777-4888-9999-000000000000";
const TASK = `${CONVERSATION}/task-3`;

function messageOf(sender: string, content: string): string {
  return JSON.stringify({ id: "word", recipient: CONVERSATION, sender, content });
}

test.each([
  ["a task's end", TASK, `Task id "${TASK}" finished with result:\nCommand exited with code 0.`, TASK],
  ["the prompt of a timer that fired", TASK, "Check the build.", TASK],
  ["a subagent's report", SUBAGENT, "The parser is fixed.", SUBAGENT],
  [
    "a subagent that ended without one",
    "system",
    `Subagent ${SUBAGENT} has gone idle. This was the subagent's most recent response:\nwalrus`,
    SUBAGENT,
  ],
  [
    "a subagent that failed",
    "system",
    `The subagent Reader (research) with id "${SUBAGENT}" encountered an error and has either stopped or failed to start execution`,
    SUBAGENT,
  ],
])("%s is a word of the one it is about, and of no other", (_what, sender, content, name) => {
  const word = wordOf(messageOf(sender, content));
  expect([TASK, SUBAGENT].filter((other) => word !== undefined && isWordOf(word, other))).toEqual([name]);
});

test("a task or a subagent that names another in its words is not that one's word", () => {
  const word = wordOf(messageOf(TASK, `Waiting for ${SUBAGENT}.`));
  expect(word !== undefined && isWordOf(word, SUBAGENT)).toBe(false);
});

test.each([
  [
    "the person's message, which has no content",
    JSON.stringify({ id: "word", sender: "user", stepPayload: "" }),
  ],
  [
    "a note that a command still runs",
    messageOf(TASK, "Background command is still running after 600s: make"),
  ],
  ["a file that is not whole yet", '{"id":"word","sen'],
])("%s is none", (_what, text) => {
  expect(wordOf(text)).toBeUndefined();
});
