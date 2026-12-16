import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, frame, refusal, result } from "./_acp-model-trace-lines.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";
import { wireObject } from "./acp-json.policy.ts";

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
const LOW_REFUSED = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const MODE_ERROR = `agy refused: ${LOW_REFUSED}`;

const MESSAGE_FAILED: Violation = {
  invariant: "Desktop is told a message could not run only when agy could not start",
  subject: "an error result for a message agy did not hold, though agy never failed to start",
  about: "user-1",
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

/** A message failed with a mode change's error, after an `agy` that took its model; `isClosed` when it then failed. */
function failedAfterRevive(isClosed: boolean): Trace {
  const trace: TraceEvent[] = [
    { kind: "user", uuid: "user-1" },
    MODE,
    refusal("d-2", MODE_ERROR),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: "gemini-4-neon", refusal: undefined },
  ];
  if (isClosed) {
    trace.push(
      { kind: "config", launch: 1, option: "thought_level", value: "low", refusal: LOW_REFUSED },
      { kind: "closed", launch: 1 },
    );
  }
  trace.push(
    frame(
      wireObject([
        ["type", "result"],
        ["subtype", "success"],
        ["user_message_uuid", "user-1"],
        ["is_error", true],
        ["result", MODE_ERROR],
      ]),
    ),
    SETTLED,
  );
  return trace;
}

test("#107 excuses a message failed with a mode change's error only while the agy that took its model still runs", () => {
  expect([false, true].map((isClosed) => isExcepted(MESSAGE_FAILED, failedAfterRevive(isClosed)))).toEqual([
    true,
    false,
  ]);
});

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
