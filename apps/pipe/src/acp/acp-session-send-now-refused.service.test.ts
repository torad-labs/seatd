import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, echo, result } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The Send now checker on a steer `agy` was shown and then refused at the door: a `too_late` on a message behind it is
 * judged by whether the steer is given again, which only the whole trace can say. Until then it waits again.
 */

const OPENED: TraceEvent = { kind: "opened", launch: 0 };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const TOO_LATE = "it was answered too late while it was the next message to run";

function subjectsOf(trace: Trace, isEnd: boolean): readonly string[] {
  return sendNowViolations(trace, { isEnd }).map((violation) => violation.subject);
}

test("a shown steer agy refused waits again until the whole trace says it was never given again", () => {
  const user3: TraceEvent = { kind: "user", uuid: "user-3", priority: "later" };
  const pressed: Trace = [
    OPENED,
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    echo("user-2"),
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    user3,
    {
      kind: "control",
      id: "d-1",
      request: wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", "user-3"],
        ["priority", "now"],
      ]),
    },
    answer("d-1", { outcome: "too_late" }),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
  ];
  const givenAgain: Trace = [
    ...pressed,
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    { kind: "prompt", launch: 0, prompt: 4, message: "user-3" },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
    SETTLED,
  ];
  const neverAgain: Trace = [
    ...pressed,
    { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-3"),
    SETTLED,
  ];
  expect([subjectsOf(pressed, false), subjectsOf(givenAgain, true), subjectsOf(neverAgain, true)]).toEqual([
    [],
    [],
    [TOO_LATE],
  ]);
});
