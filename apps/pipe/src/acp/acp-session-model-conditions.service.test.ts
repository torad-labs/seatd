import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { result, stoppedResult } from "./_acp-model-trace-lines.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";

/*
 * The known defects' conditions on hand-built traces: each excuses its violation in the state that produces it, and
 * not in a neighbouring state that the regression it would hide also produces.
 */

const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const OPENER_REFUSED: Violation = {
  invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
  subject: "the opening message agy refused, in a turn that ended as a success",
  about: "user-1",
};

test("#89 judges the result of the turn the message's last prompt opened, not an earlier one", () => {
  const refusedLaterFailed: Trace = [
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-1", true),
    SETTLED,
  ];
  expect(isExcepted(OPENER_REFUSED, refusedLaterFailed)).toBe(false);
});

test("an exception excuses only the message it concerns: the same violation about another message is not", () => {
  const cancelled = (prompt: number): TraceEvent => ({ kind: "prompt_end", prompt, ending: "cancelled" });
  // `agy` stopped both turns; only the first is reported as a success, as #90 does.
  const twoStops: Trace = [
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    cancelled(1),
    stoppedResult("user-1"),
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    cancelled(2),
    result("user-2", true),
    { kind: "input_closed" },
    SETTLED,
  ];
  const named: Omit<Violation, "about"> = {
    invariant: "a turn agy stopped ends with an error result, as Claude Code's does",
    subject: "a turn agy ended as cancelled, reported as a success",
  };
  expect(violationsOf(twoStops, { isEnd: true })).toEqual([{ ...named, about: "user-1" }]);
  const aboutEach = ["user-1", "user-2"].map((about: string): Violation => ({ ...named, about }));
  expect(aboutEach.map((violation) => isExcepted(violation, twoStops))).toEqual([true, false]);
});
