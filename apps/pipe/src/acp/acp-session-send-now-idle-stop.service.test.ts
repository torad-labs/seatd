import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, endedWithNone, result } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The Send now checker on a stop that reaches an `agy` running nothing, as when it has turned a prompt away and the
 * session has not read that yet: the turn was stopped, as nothing of it was left to stop. Sending no stop, or running
 * more of the turn after it, still breaks what Send now promised. The turn is judged alike whether it ends with its
 * result or with none.
 */

const MISSED = "the work it was pressed in was not stopped";
const IDLE_STOP: TraceEvent = { kind: "cancel_idle", launch: 0 };
const PRESS: TraceEvent = {
  kind: "control",
  id: "d-1",
  request: wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", "user-2"],
    ["priority", "now"],
  ]),
};

/**
 * `agy` failed `user-3`, steered into `user-1`'s turn, and is given it again as prompt 3, which ends as `last` says.
 * Send now on `user-2` is `applied` before that, with `stop` sent for it. What is reported when the turn ends with its
 * result, then with none.
 */
function subjectsOf(
  stop: readonly TraceEvent[],
  last: Pick<Extract<TraceEvent, { readonly kind: "prompt_end" }>, "ending" | "isAtDoor">,
): readonly (readonly string[])[] {
  const trace: Trace = [
    { kind: "opened", launch: 0 },
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-3" },
    { kind: "user", uuid: "user-2", priority: "later" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
    PRESS,
    ...stop,
    answer("d-1", { outcome: "applied" }),
    { kind: "prompt_end", prompt: 3, ...last },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 4, message: "user-2" },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
  return [trace, endedWithNone(trace, "user-1", "user-2")].map((run) =>
    sendNowViolations(run).map(({ subject }) => subject),
  );
}

test("a stop that found agy running nothing stopped the turn, when agy turned away all it was given of it since", () => {
  expect(subjectsOf([IDLE_STOP], { ending: "refused", isAtDoor: true })).toEqual([[], []]);
});

test("no stop sent is reported, though agy was running nothing", () => {
  expect(subjectsOf([], { ending: "refused", isAtDoor: true })).toEqual([[MISSED], [MISSED]]);
});

test.each(["done", "refused"] as const)(
  "a prompt of the turn that agy took after a stop found it running nothing, and ended as %s, is reported",
  (ending) => {
    expect(subjectsOf([IDLE_STOP], { ending })).toEqual([[MISSED], [MISSED]]);
  },
);
