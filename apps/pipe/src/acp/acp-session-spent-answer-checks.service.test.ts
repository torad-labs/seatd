import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { stop, stoppedResult } from "./_acp-model-trace-lines.ts";
import { flowViolations } from "./_acp-session-flow-checks.ts";

/*
 * A message the same `agy` let go of unread twice is not given to it a third time, and is answered in its place, from
 * the person's side: a result saying it was stopped is its answer, not a claim that `agy` read it. A message `agy` took
 * once and let go of unread is still owed to `agy` again: a stopped answer in its place is no answer.
 */

/** Two steered messages `agy` let go of unread at a Stop, given back to it in one prompt, and let go of at a second. */
const TAKEN_TWICE: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "user", uuid: "user-3" },
  { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  { kind: "prompt_end", prompt: 2, ending: "done" },
  ...stop("d-4"),
  { kind: "cancel", launch: 0 },
  { kind: "prompt_end", prompt: 3, ending: "cancelled" },
  stoppedResult("user-1"),
  { kind: "prompt", launch: 0, prompt: 4, message: "user-2", joined: ["user-3"] },
  ...stop("d-5"),
  { kind: "cancel", launch: 0 },
  { kind: "prompt_end", prompt: 4, ending: "cancelled" },
  stoppedResult("user-2"),
  stoppedResult("user-3"),
];

/** A steered message `agy` let go of unread at a Stop, answered as stopped in place of being given again. */
const TAKEN_ONCE: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  ...stop("d-3"),
  { kind: "cancel", launch: 0 },
  { kind: "prompt_end", prompt: 2, ending: "cancelled" },
  stoppedResult("user-1"),
  stoppedResult("user-2"),
];

function subjectsAbout(trace: Trace, message: string): readonly string[] {
  return flowViolations(trace, { isEnd: true })
    .filter((violation) => violation.about === message)
    .map((violation) => violation.subject);
}

test("a message the same agy let go of unread twice, answered as stopped after the turn's result, is answered", () => {
  expect(subjectsAbout(TAKEN_TWICE, "user-3")).toEqual([]);
});

test("a message agy took once and let go of unread, answered as stopped in place of being given again, is still owed", () => {
  expect(subjectsAbout(TAKEN_ONCE, "user-2")).toEqual(
    expect.arrayContaining([
      "a result naming a message that opened no turn",
      "a message agy held only as the copy it kept, which it reads and does not act on",
    ]),
  );
});
