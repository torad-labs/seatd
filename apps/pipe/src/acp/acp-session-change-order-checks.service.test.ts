import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";

/*
 * The check that a message sent after a change of model, effort or mode reaches `agy` only once `agy` was given that
 * change (`_acp-session-change-order-checks.ts`), on hand-built traces: what it must flag, and what it must not.
 */

const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const TO_PLAN: TraceEvent = {
  kind: "control",
  id: "d-1",
  request: { subtype: "set_permission_mode", mode: "plan" },
};
const GIVEN_PLAN: TraceEvent = { kind: "mode_set", launch: 0, mode: "plan" };
const ENDED: Trace = [{ kind: "prompt_end", prompt: 1, ending: "done" }, result("user-1"), SETTLED];

/** The invariants a hand-built trace breaks. */
function brokenBy(trace: Trace): readonly string[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

test("a mode agy reports from its opening handshake does not give a pending change Desktop asked for", () => {
  const plan: Trace = [
    { kind: "control", id: "d-1", request: { subtype: "set_permission_mode", mode: "plan" } },
    USER_1,
    { kind: "mode_set", launch: 0, mode: "default" },
    PROMPT_1,
    { kind: "mode_set", launch: 0, mode: "plan" },
    answer("d-1"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(brokenBy(plan)).toEqual([
    "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
  ]);
});

test("a change sent again is a new one only once every copy sent under its id was answered", () => {
  const whileOneWaits: Trace = [
    TO_PLAN,
    TO_PLAN,
    GIVEN_PLAN,
    answer("d-1"),
    TO_PLAN,
    USER_1,
    PROMPT_1,
    answer("d-1"),
    answer("d-1"),
    ...ENDED,
  ];
  expect(brokenBy(whileOneWaits)).toEqual([]);
  const onceAllAnswered: Trace = [
    TO_PLAN,
    TO_PLAN,
    GIVEN_PLAN,
    answer("d-1"),
    answer("d-1"),
    TO_PLAN,
    USER_1,
    PROMPT_1,
    answer("d-1"),
    ...ENDED,
  ];
  expect(brokenBy(onceAllAnswered)).toEqual([
    "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
  ]);
});

test("a change sent again after a copy of it failed holds the message after it until agy is asked for it", () => {
  const failed: Trace = [TO_PLAN, TO_PLAN, refusal("d-1", "agy is unavailable")];
  const answered: Trace = [answer("d-1"), answer("d-1")];
  const aheadOfIt: Trace = [...failed, TO_PLAN, USER_1, PROMPT_1, GIVEN_PLAN, ...answered, ...ENDED];
  expect(brokenBy(aheadOfIt)).toEqual([
    "a message sent after a change of model, effort or mode reaches agy only once agy was given that change",
  ]);
  const afterIt: Trace = [...failed, TO_PLAN, USER_1, GIVEN_PLAN, PROMPT_1, ...answered, ...ENDED];
  expect(brokenBy(afterIt)).toEqual([]);
  const askedBetween: Trace = [...failed, GIVEN_PLAN, TO_PLAN, USER_1, PROMPT_1, ...answered, ...ENDED];
  expect(brokenBy(askedBetween)).toEqual([]);
});
