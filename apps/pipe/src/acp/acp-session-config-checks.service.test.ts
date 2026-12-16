import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";

/*
 * The model picker's checks and their exceptions, on hand-built traces: a change judged against what `agy` holds and
 * refused, and each known violation excused only in the state that produces it, for the one request it concerns.
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? "";
const XENON_ID = "gem-4-xenon";
const XENON_REFUSED = `Model "${XENON_ID}" is not offered`;
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const INITIALIZE: TraceEvent = { kind: "control", id: "d-1", request: { subtype: "initialize" } };
const OPENED: Trace = [
  INITIALIZE,
  { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
  answer("d-1"),
];

function setModel(id: string, model: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "set_model", model } };
}

function verdictsOf(trace: Trace): readonly (readonly [string, string | undefined, boolean])[] {
  return violationsOf(trace, { isEnd: true }).map((found) => [
    found.subject,
    found.about,
    isExcepted(found, trace),
  ]);
}

test("a change agy refused, answered with agy's own words, breaks nothing", () => {
  const trace: Trace = [
    ...OPENED,
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    refusal("d-2", `agy refused: ${XENON_REFUSED}`),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([]);
});

test("a model claimed while agy runs is not excused as a change that joined an open", () => {
  const trace: Trace = [...OPENED, setModel("d-2", ARGON_NAME), answer("d-2"), SETTLED];
  expect(verdictsOf(trace)).toEqual([["a model answered as taken that agy does not hold", "d-2", false]]);
});

test("a change that joined an open in flight is excused, and only that change", () => {
  const trace: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    { kind: "open_held", launch: 1 },
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "open_released", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "config", launch: 1, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    answer("d-2"),
    setModel("d-3", ARGON_NAME),
    answer("d-3"),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([
    ["a model answered as taken that agy does not hold", "d-2", true],
    ["a model answered as taken that agy does not hold", "d-3", false],
  ]);
});

test("a launch flag sent before initialize, which agy then refused, is excused as one", () => {
  const refusedAt = (id: string): Trace => [
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    { kind: "closed", launch: 0 },
    refusal(id, `agy refused: ${XENON_REFUSED}`),
  ];
  const beforeInitialize: Trace = [
    setModel("d-2", UNOFFERED_MODEL),
    answer("d-2"),
    INITIALIZE,
    ...refusedAt("d-1"),
    SETTLED,
  ];
  expect(verdictsOf(beforeInitialize)).toEqual([
    ["a change answered before initialize, which agy then refused", "d-2", true],
  ]);
});

test("a running agy's refusal left out of an error is not excused as one at an open", () => {
  const trace: Trace = [
    ...OPENED,
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    refusal("d-2", "The agent is not available to confirm the configuration."),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([
    ["an error leaving out agy's refusal of model while running", "d-2", false],
  ]);
});
