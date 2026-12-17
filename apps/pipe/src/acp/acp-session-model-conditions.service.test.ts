import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { card, result } from "./_acp-model-trace-lines.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";

/*
 * The known defects' conditions on hand-built traces: each excuses its violation in the state that produces it, and
 * not in a neighbouring state that the regression it would hide also produces.
 */

const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const QUESTION: TraceEvent = { kind: "ask", launch: 0, id: 1002, method: "session/request_permission" };
const OPENER_REFUSED: Violation = {
  invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
  subject: "the opening message agy refused, in a turn that ended as a success",
  about: "user-1",
};

/**
 * `user-1` opens a turn `agy` refuses at the door while a question it asked waits, with `user-2` steered over it before
 * the refusal is read; `before` is what came between the question and `user-1`'s prompt, `isError` the result, and
 * `question` what `agy` asked.
 */
function refusedOverQuestion(before: readonly TraceEvent[], isError: boolean, question = QUESTION): Trace {
  return [
    question,
    ...before,
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "refused" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-1", isError),
    SETTLED,
  ];
}

test("#89 excuses an opener refused over a question the translator had not read, with a success result", () => {
  expect(isExcepted(OPENER_REFUSED, refusedOverQuestion([], false))).toBe(true);
});

test("#89 excuses nothing once the question was read: its card was shown before the opener was given", () => {
  expect(isExcepted(OPENER_REFUSED, refusedOverQuestion([card("q-1")], false))).toBe(false);
});

test("#89 excuses nothing once the question was answered before the opener was given", () => {
  const answered: TraceEvent = { kind: "reply", launch: 0, id: 1002 };
  expect(isExcepted(OPENER_REFUSED, refusedOverQuestion([answered], false))).toBe(false);
});

test("#89 excuses nothing when the turn's result says it failed", () => {
  expect(isExcepted(OPENER_REFUSED, refusedOverQuestion([], true))).toBe(false);
});

test("#89 excuses nothing when what agy asked opens no card, as a file read does not", () => {
  const read: TraceEvent = { kind: "ask", launch: 0, id: 1002, method: "fs/read_text_file" };
  expect(isExcepted(OPENER_REFUSED, refusedOverQuestion([], false, read))).toBe(false);
});
