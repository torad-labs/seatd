import { expect, test } from "bun:test";
import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { CLOSED_UNANSWERED } from "./acp-control.policy.ts";

/*
 * A change the session's close answers as still owed (`answerPendingControls`) gave no reason of `agy`'s only when
 * none reached the translator for it: a refusal `agy` gave meanwhile that answered another change was that one's. A
 * refusal of its own the translator heard, left out of the close's answer, is a reason the error hides (the review of
 * #444: a reopened `agy` refused the change before its adoption, held on the transcript, let the change be answered).
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const REFUSED = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const HIDDEN = "an error leaving out agy's refusal of thought_level while running";

function effortLow(id: string): TraceEvent {
  return {
    kind: "control",
    id,
    request: { subtype: "apply_flag_settings", settings: { effortLevel: "low" } },
  };
}

/** `agy` opens, `changes` happen, Desktop's input closes, and the session closes `agy`. */
function closedAfter(changes: readonly TraceEvent[]): Trace {
  return [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    { kind: "opened", launch: 0 },
    { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
    answer("d-1"),
    ...changes,
  ];
}

function hiddenOf(trace: Trace): readonly (readonly [string, string | undefined])[] {
  return violationsOf(trace, { isEnd: true })
    .filter((found) => found.invariant === "a refused change's error carries agy's own reason")
    .map((found) => [found.subject, found.about]);
}

const REFUSAL: TraceEvent = {
  kind: "config",
  launch: 0,
  option: "thought_level",
  value: "low",
  refusal: REFUSED,
};
const CLOSE: readonly TraceEvent[] = [{ kind: "input_closed" }, { kind: "closed", launch: 0 }];

test("a change whose own refusal reached the translator, answered by the close as still owed, hides it", () => {
  const trace = closedAfter([effortLow("d-2"), REFUSAL, ...CLOSE, refusal("d-2", CLOSED_UNANSWERED)]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

test("a change waiting behind another, whose refusal answered that one, is answered by the close with no reason", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    effortLow("d-3"),
    REFUSAL,
    refusal("d-2", `agy refused: ${REFUSED}`),
    ...CLOSE,
    refusal("d-3", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([]);
});

test("a later refusal another change carries does not account for an earlier one the close's answer leaves out", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    REFUSAL,
    effortLow("d-3"),
    { ...REFUSAL },
    refusal("d-3", `agy refused: ${REFUSED}`),
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});
