import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { stop, stoppedResult } from "./_acp-model-trace-lines.ts";
import { flowViolations } from "./_acp-session-flow-checks.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * A message the same `agy` let go of unread twice is not given to it a third time, and is answered in its place, from
 * the person's side: a result saying it was stopped is its answer, not a claim that `agy` read it. A message `agy` took
 * once and let go of unread is still owed to `agy` again: a stopped answer in its place is no answer. So is one whose own
 * turn ended with no result, however that turn ended.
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

const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const EXIT: ModelOp = { kind: "exit", isPromptFirst: false };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
/** `agy` exits before it reads the second message, which is given again as a turn of its own. */
const GIVEN_AGAIN: readonly ModelOp[] = [USER, { kind: "read", isCut: false }, USER, EXIT];

function ask(isUnread: boolean): ModelOp {
  return { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread };
}

test.each([
  ["stopped while agy ran it", [...GIVEN_AGAIN, LATER, SEND_NOW, { kind: "finish", end: "cancelled" }]],
  [
    "stopped once agy ran nothing of it",
    [
      ...GIVEN_AGAIN,
      USER,
      LATER,
      ask(true),
      { kind: "withdraw", pick: 0 },
      ask(false),
      { kind: "finish", end: "failed" },
      SEND_NOW,
    ],
  ],
  ["lost with its agy", [...GIVEN_AGAIN, USER, { kind: "slow_open", isSlow: true }, EXIT, LATER, SEND_NOW]],
] as const)(
  "a message whose turn ended with no result, %s, is owed to agy until it is given again",
  async (_how, ops) => {
    const { trace } = await runModel(ops);
    const next = trace.findLastIndex((event) => event.kind === "prompt" && event.joined?.includes("user-2"));
    const prompt = trace[next];
    if (prompt?.kind !== "prompt") {
      throw new Error("user-2 was not given again behind another message");
    }
    expect(subjectsAbout(trace, "user-2")).toEqual([]);
    expect(subjectsAbout(trace.with(next, { ...prompt, joined: [] }), "user-2")).toEqual([
      "a message agy held only as the copy it kept, which it reads and does not act on",
    ]);
  },
);
