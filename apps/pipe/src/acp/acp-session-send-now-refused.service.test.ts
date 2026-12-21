import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, echo, result } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The Send now checker on a steer `agy` was shown and then refused at the door: a `too_late` on a message behind it is
 * judged by the steer's next give. Given in a later turn, the steer waited ahead and the answer was right; given again
 * in the turn open at the press, or never, it did not, and the pressed message was next.
 */

const OPENED: TraceEvent = { kind: "opened", launch: 0 };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const TOO_LATE = "it was answered too late while it was the next message to run";
/** The prompts after the refused steer's: the next give, and the one after it. */
const GIVEN_AGAIN = 3;
const AFTER_IT = 4;

function subjectsOf(trace: Trace, isEnd: boolean): readonly string[] {
  return sendNowViolations(trace, { isEnd }).map((violation) => violation.subject);
}

const PRESS: readonly TraceEvent[] = [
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
];

/** user-1's turn runs, user-2 is steered into it, shown, and refused at the door; Send now on user-3, too late. */
const AT_PRESS: Trace = [
  OPENED,
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  echo("user-2"),
  { kind: "prompt_end", prompt: 2, ending: "refused" },
  { kind: "user", uuid: "user-3", priority: "later" },
  ...PRESS,
];
const TURN_1_ENDS: readonly TraceEvent[] = [
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
];

function runs(message: string, prompt: number): readonly TraceEvent[] {
  return [
    { kind: "prompt", launch: 0, prompt, message },
    { kind: "prompt_end", prompt, ending: "done" },
    result(message),
  ];
}

test("a too_late behind a refused steer is judged by the steer's next give, which a mid-run check cannot see", () => {
  // Given again in a later turn, ahead of user-3: it waited ahead, so the answer was right.
  const laterTurn: Trace = [
    ...AT_PRESS,
    ...TURN_1_ENDS,
    ...runs("user-2", GIVEN_AGAIN),
    ...runs("user-3", AFTER_IT),
    SETTLED,
  ];
  // Given again in user-1's turn, still open: that turn's work, so user-3 was next.
  const sameTurn: Trace = [
    ...AT_PRESS,
    { kind: "prompt", launch: 0, prompt: GIVEN_AGAIN, message: "user-2" },
    { kind: "prompt_end", prompt: GIVEN_AGAIN, ending: "done" },
    ...TURN_1_ENDS,
    ...runs("user-3", AFTER_IT),
    SETTLED,
  ];
  // Never given again: taken, as the outcome rule has it, so user-3 was next.
  const neverAgain: Trace = [...AT_PRESS, ...TURN_1_ENDS, ...runs("user-3", GIVEN_AGAIN), SETTLED];
  expect([
    subjectsOf(AT_PRESS, false),
    subjectsOf(laterTurn, true),
    subjectsOf(sameTurn, true),
    subjectsOf(neverAgain, true),
  ]).toEqual([[], [], [TOO_LATE], [TOO_LATE]]);
});
