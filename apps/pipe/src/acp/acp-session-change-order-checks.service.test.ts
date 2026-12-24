import { expect, test } from "bun:test";
import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal, result } from "./_acp-model-trace-lines.ts";
import { changeOrderViolations } from "./_acp-session-change-order-checks.ts";

/*
 * The check that a message sent after a change of model or effort reaches `agy` only once `agy` was given that
 * change (`_acp-session-change-order-checks.ts`), on hand-built traces: what it must flag, and what it must not.
 */

const NEON: (typeof OFFERED_MODELS)[0] = OFFERED_MODELS[0];
const ARGON: (typeof OFFERED_MODELS)[1] = OFFERED_MODELS[1];
const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const TO_NEON: TraceEvent = {
  kind: "control",
  id: "d-1",
  request: { subtype: "set_model", model: NEON.desktop },
};
const GIVEN_NEON: TraceEvent = {
  kind: "config",
  launch: 0,
  option: "model",
  value: NEON.upstream,
  refusal: undefined,
};
const ENDED: Trace = [{ kind: "prompt_end", prompt: 1, ending: "done" }, result("user-1"), SETTLED];

/** The messages a hand-built trace gives before a change sent before them. */
function givenEarly(trace: Trace): readonly (string | undefined)[] {
  return changeOrderViolations(trace).map((violation) => violation.about);
}

test("a model agy opens with does not give a pending change to another Desktop asked for", () => {
  const opened: Trace = [
    TO_NEON,
    USER_1,
    { kind: "config", launch: 0, option: "model", value: ARGON.upstream, refusal: undefined },
    PROMPT_1,
    GIVEN_NEON,
    answer("d-1"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(givenEarly(opened)).toEqual(["user-1"]);
});

test("a change sent again is a new one only once every copy sent under its id was answered", () => {
  const whileOneWaits: Trace = [
    TO_NEON,
    TO_NEON,
    GIVEN_NEON,
    answer("d-1"),
    TO_NEON,
    USER_1,
    PROMPT_1,
    answer("d-1"),
    answer("d-1"),
    ...ENDED,
  ];
  expect(givenEarly(whileOneWaits)).toEqual([]);
  const onceAllAnswered: Trace = [
    TO_NEON,
    TO_NEON,
    GIVEN_NEON,
    answer("d-1"),
    answer("d-1"),
    TO_NEON,
    USER_1,
    PROMPT_1,
    answer("d-1"),
    ...ENDED,
  ];
  expect(givenEarly(onceAllAnswered)).toEqual(["user-1"]);
});

test("a change sent again after a copy of it failed holds the message after it until agy is asked for it", () => {
  const failed: Trace = [TO_NEON, TO_NEON, refusal("d-1", "agy is unavailable")];
  const answered: Trace = [answer("d-1"), answer("d-1")];
  const aheadOfIt: Trace = [...failed, TO_NEON, USER_1, PROMPT_1, GIVEN_NEON, ...answered, ...ENDED];
  expect(givenEarly(aheadOfIt)).toEqual(["user-1"]);
  const afterIt: Trace = [...failed, TO_NEON, USER_1, GIVEN_NEON, PROMPT_1, ...answered, ...ENDED];
  expect(givenEarly(afterIt)).toEqual([]);
  const askedBetween: Trace = [...failed, GIVEN_NEON, TO_NEON, USER_1, PROMPT_1, ...answered, ...ENDED];
  expect(givenEarly(askedBetween)).toEqual([]);
});
