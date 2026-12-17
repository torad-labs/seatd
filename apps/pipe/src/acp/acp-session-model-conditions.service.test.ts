import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, result, stoppedResult } from "./_acp-model-trace-lines.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";

/*
 * The known defects' conditions on hand-built traces: each excuses its violation in the state that produces it, and
 * not in a neighbouring state that the regression it would hide also produces.
 */

const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const DRAIN: TraceEvent = { kind: "control", id: "d-1", request: { subtype: "seatd_drain_before_replace" } };
const MODE: TraceEvent = {
  kind: "control",
  id: "d-2",
  request: { subtype: "set_permission_mode", mode: "plan" },
};

const DRAIN_HELD: Violation = {
  invariant: "a Desktop control request is answered by the end",
  subject: "seatd_drain_before_replace",
  about: "d-1",
};
const OPENER_REFUSED: Violation = {
  invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
  subject: "the opening message agy refused, in a turn that ended as a success",
  about: "user-1",
};

/** A drain sent before `agy` began a turn of its own, while another control waited; `isAnswered` when it then was. */
function drainBehindControl(isAnswered: boolean): Trace {
  const trace: TraceEvent[] = [DRAIN, MODE, { kind: "update", launch: 0, update: "agent_message_chunk" }];
  if (isAnswered) {
    trace.push(answer("d-2"));
  }
  trace.push({ kind: "input_closed" }, result(null), SETTLED);
  return trace;
}

test("#86 excuses a drain that waited behind another control only when that control was answered in agy's turn", () => {
  expect([true, false].map((isAnswered) => isExcepted(DRAIN_HELD, drainBehindControl(isAnswered)))).toEqual([
    true,
    false,
  ]);
});

/**
 * A drain behind a control answered in `agy`'s own turn, while a Stop answers `user-1` inside that turn; `isGiven` when
 * `agy` had been given `user-1` before, so the answer ended a turn of its own.
 */
function drainPastStoppedMessage(isGiven: boolean): Trace {
  const trace: TraceEvent[] = [{ kind: "user", uuid: "user-1" }];
  if (isGiven) {
    trace.push({ kind: "prompt", launch: 0, prompt: 1, message: "user-1" });
  }
  trace.push(DRAIN, MODE, { kind: "update", launch: 0, update: "agent_thought_chunk" }, answer("d-2"));
  trace.push(stoppedResult("user-1"), { kind: "input_closed" }, result(null), SETTLED);
  return trace;
}

test("#86 reads past a Stop's answer for a message agy was never given, which ends no turn of agy's (#119)", () => {
  expect([false, true].map((isGiven) => isExcepted(DRAIN_HELD, drainPastStoppedMessage(isGiven)))).toEqual([
    true,
    false,
  ]);
});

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
