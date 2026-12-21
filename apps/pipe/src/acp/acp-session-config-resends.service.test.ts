import { expect, test } from "bun:test";
import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { CLOSED_UNANSWERED } from "./acp-control.policy.ts";

/*
 * Transitive resend waves, undelivered held refusals, and inherited initial-effort refusals in the session model's
 * refusal-reason check (`_acp-session-config-checks.ts`).
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const XENON_ID = "gem-4-xenon";
const REFUSED = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const HIDDEN = "an error leaving out agy's refusal of thought_level while running";
const START_HIDDEN = "an error leaving out why agy could not start";
const START_FAILURE = "agy could not be started";
const REFUSAL: TraceEvent = {
  kind: "config",
  launch: 0,
  option: "thought_level",
  value: "low",
  refusal: REFUSED,
};
const CLOSE: readonly TraceEvent[] = [{ kind: "input_closed" }, { kind: "closed", launch: 0 }];

function effort(id: string, effortLevel: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "apply_flag_settings", settings: { effortLevel } } };
}

function setNeon(id: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "set_model", model: OFFERED_MODELS[0]?.desktop ?? "" } };
}

function getSettings(id: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "get_settings" } };
}

function xenonRefused(launch: number): TraceEvent {
  return {
    kind: "config",
    launch,
    option: "model",
    value: XENON_ID,
    refusal: `model ${XENON_ID} is not offered`,
  };
}

function afterNeonOpen(events: readonly TraceEvent[]): Trace {
  return [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    { kind: "opened", launch: 0 },
    { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
    answer("d-1"),
    ...events,
  ];
}

function hiddenOf(trace: Trace): readonly (readonly [string, string | undefined])[] {
  return violationsOf(trace, { isEnd: true })
    .filter((found) => found.invariant === "a refused change's error carries agy's own reason")
    .map((found) => [found.subject, found.about]);
}

test("a staggered chain of three resends under one id still owes the first request's refused open", () => {
  const trace: Trace = [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    { kind: "opened", launch: 0 },
    xenonRefused(0),
    { kind: "closed", launch: 0 },
    answer("d-1"),
    effort("d-2", "low"),
    { kind: "opened", launch: 1 },
    xenonRefused(1),
    { kind: "closed", launch: 1 },
    setNeon("d-3"),
    { kind: "opened", launch: 2 },
    { kind: "config", launch: 2, option: "model", value: NEON_ID, refusal: undefined },
    answer("d-3"),
    effort("d-2", "low"),
    { ...REFUSAL, launch: 2 },
    refusal("d-2", `agy refused: ${REFUSED}`),
    effort("d-2", "low"),
    { ...REFUSAL, launch: 2 },
    refusal("d-2", `agy refused: ${REFUSED}`),
    { kind: "input_closed" },
    { kind: "closed", launch: 2 },
    refusal("d-2", CLOSED_UNANSWERED),
  ];
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

test("reusing an id after every earlier request under it was answered starts a separate close-check group", () => {
  const trace = afterNeonOpen([
    effort("d-2", "low"),
    REFUSAL,
    refusal("d-2", "generic error"),
    effort("d-2", "low"),
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

test("an undelivered held refusal does not excuse a later start failure whose error hides why agy failed", () => {
  const trace = afterNeonOpen([
    effort("d-2", "low"),
    { ...REFUSAL, isHeld: true },
    { kind: "exited", launch: 0 },
    { kind: "start_failed" },
    refusal("d-2", `agy refused: ${REFUSED}`),
  ]);
  expect(hiddenOf(trace)).toEqual([[START_HIDDEN, "d-2"]]);
});

test("overlapping model picks under one id are not faulted for an inherited effort refused when the model opened", () => {
  const trace = afterNeonOpen([
    { kind: "exited", launch: 0 },
    setNeon("d-2"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { ...REFUSAL, launch: 1 },
    setNeon("d-2"),
    answer("d-2"),
    { kind: "input_closed" },
    { kind: "closed", launch: 1 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([]);
});

test("a settings read sharing a change's id contributes no observed refusal to the change's close check", () => {
  const trace = afterNeonOpen([
    { kind: "exited", launch: 0 },
    getSettings("d-2"),
    { kind: "start_failed" },
    setNeon("d-2"),
    refusal("d-2", START_FAILURE),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "input_closed" },
    { kind: "closed", launch: 1 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([]);
});

test("overlapping high-effort resends are not faulted for an inherited low effort refused at open", () => {
  const trace = afterNeonOpen([
    { kind: "exited", launch: 0 },
    effort("d-2", "high"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { ...REFUSAL, launch: 1 },
    { kind: "config", launch: 1, option: "thought_level", value: "high", refusal: undefined },
    effort("d-2", "high"),
    answer("d-2"),
    { kind: "input_closed" },
    { kind: "closed", launch: 1 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([]);
});

test("an inherited low-effort refusal at open cannot excuse an erroneous refusal of a high-effort change", () => {
  const trace = afterNeonOpen([
    { kind: "exited", launch: 0 },
    effort("d-2", "high"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { ...REFUSAL, launch: 1 },
    refusal("d-2", `agy refused: ${REFUSED}`),
  ]);
  expect(hiddenOf(trace)).toEqual([["an error naming no reason of agy's", "d-2"]]);
});
