import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, frame, refusal, result } from "./_acp-model-trace-lines.ts";
import { configSituationsOf } from "./_acp-session-config-coverage.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isExcepted } from "./_acp-session-model-exceptions.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The model picker's checks and their exceptions, on hand-built traces: a change judged against what `agy` holds and
 * refused, and each known violation excused only in the state that produces it, for the one request it concerns. A
 * change answered for an open in flight, and a model refused at an open, are excused nowhere: their defects (#104,
 * #106) are fixed, and these traces show the checks catch them coming back.
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const ARGON_ID: string = OFFERED_MODELS[1]?.upstream ?? "";
const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? "";
const XENON_ID = "gem-4-xenon";
const XENON_REFUSED = `Model "${XENON_ID}" is not offered`;
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const INITIALIZE: TraceEvent = { kind: "control", id: "d-1", request: { subtype: "initialize" } };
const OPENED: Trace = [
  INITIALIZE,
  { kind: "opened", launch: 0 },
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

function aboutOf(trace: Trace, about: string): readonly (readonly [string, string | undefined, boolean])[] {
  return verdictsOf(trace).filter((verdict) => verdict[1] === about);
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

test("a model claimed while agy runs that agy does not hold is caught", () => {
  const trace: Trace = [...OPENED, setModel("d-2", ARGON_NAME), answer("d-2"), SETTLED];
  expect(verdictsOf(trace)).toEqual([["a model answered as taken that agy does not hold", "d-2", false]]);
});

test("a change sent while agy opens, answered as taken though the agy that opened refused it, is caught", () => {
  const trace: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    { kind: "open_held", launch: 1 },
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "open_released", launch: 1 },
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "config", launch: 1, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    answer("d-2"),
    setModel("d-3", ARGON_NAME),
    answer("d-3"),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([
    ["a model answered as taken that agy does not hold", "d-2", false],
    ["a model answered as taken that agy does not hold", "d-3", false],
  ]);
});

test("a launch flag sent before initialize, which agy then refused, is excused as one", () => {
  const refusedAt = (id: string): Trace => [
    { kind: "opened", launch: 0 },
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

test("a running agy's refusal left out of an error is caught", () => {
  const trace: Trace = [
    ...OPENED,
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    refusal("d-2", "session closed before agy answered"),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([
    ["an error leaving out agy's refusal of model while running", "d-2", false],
  ]);
});

test("a model refused at the open a change started, answered without agy's words, is caught", () => {
  const trace: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    { kind: "closed", launch: 1 },
    refusal("d-2", `seatd-pipe: agy refused initial model ${XENON_ID}`),
    SETTLED,
  ];
  expect(aboutOf(trace, "d-2")).toEqual([
    ["an error leaving out agy's refusal of model at open", "d-2", false],
  ]);
});

test("a closed connection while Desktop's input is open does not excuse the model checks", () => {
  const trace: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    setModel("d-2", ARGON_NAME),
    { kind: "closed", launch: 0 },
    { kind: "opened", launch: 1 },
    {
      kind: "config",
      launch: 1,
      option: "model",
      value: ARGON_ID,
      refusal: `Model "${ARGON_ID}" is not offered`,
    },
    refusal("d-2", "session closed before agy answered"),
    SETTLED,
  ];
  const verdicts = aboutOf(trace, "d-2");
  expect(verdicts.some(([subject, , excused]) => subject.startsWith("a model agy offers") && !excused)).toBe(
    true,
  );
  expect(
    verdicts.some(
      ([subject, , excused]) => subject.startsWith("an error leaving out agy's refusal") && !excused,
    ),
  ).toBe(true);
});

test("a change sent before initialize but answered once the open had begun is not excused as a launch flag", () => {
  const answeredLate: Trace = [
    setModel("d-2", UNOFFERED_MODEL),
    INITIALIZE,
    { kind: "opened", launch: 0 },
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    { kind: "closed", launch: 0 },
    answer("d-2"),
    refusal("d-1", `agy refused: ${XENON_REFUSED}`),
    SETTLED,
  ];
  expect(aboutOf(answeredLate, "d-2")).toEqual([
    ["a change answered while no agy held settings, which agy then refused", "d-2", false],
  ]);
});

test("a result naming the model Desktop chose, while the agy running took another, is caught", () => {
  const relaunchedOnAnother: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    setModel("d-2", ARGON_NAME),
    answer("d-2"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 1, prompt: 1, message: "user-1" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    frame(
      wireObject([
        ["type", "result"],
        ["subtype", "success"],
        ["user_message_uuid", "user-1"],
        ["is_error", false],
        ["modelUsage", { [ARGON_NAME]: {} }],
      ]),
    ),
    SETTLED,
  ];
  const shown = verdictsOf(relaunchedOnAnother).filter(
    (verdict) => verdict[0] === "a line naming a model the running agy does not hold",
  );
  expect(shown).toEqual([["a line naming a model the running agy does not hold", "frame 12", false]]);
});

test("a running agy's first refusal of a model, after an open that asked for none, is not taken for the open's", () => {
  const trace: Trace = [
    INITIALIZE,
    { kind: "opened", launch: 0 },
    answer("d-1"),
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    refusal("d-2", "session closed before agy answered"),
    SETTLED,
  ];
  expect(verdictsOf(trace)).toEqual([
    ["an error leaving out agy's refusal of model while running", "d-2", false],
  ]);
});

test("a settings read naming a model agy refused, after agy took another, is caught", () => {
  const trace: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    { kind: "open_held", launch: 1 },
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "open_released", launch: 1 },
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "config", launch: 1, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    answer("d-2"),
    setModel("d-3", ARGON_NAME),
    { kind: "config", launch: 1, option: "model", value: ARGON_ID, refusal: undefined },
    answer("d-3"),
    { kind: "control", id: "d-4", request: { subtype: "get_settings" } },
    answer("d-4", { applied: { model: UNOFFERED_MODEL } }),
    SETTLED,
  ];
  expect(aboutOf(trace, "d-4")).toEqual([["settings naming a model agy does not hold", "d-4", false]]);
});

test("a choice made after the session closed a launch whose open failed counts as made after an open failed", () => {
  const trace: Trace = [
    INITIALIZE,
    { kind: "opened", launch: 0 },
    { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
    { kind: "config", launch: 0, option: "thought_level", value: "low", refusal: "not offered" },
    { kind: "closed", launch: 0 },
    refusal("d-1", "agy refused: not offered"),
    setModel("d-2", ARGON_NAME),
    answer("d-2"),
    SETTLED,
  ];
  expect(configSituationsOf(trace).has("a model agy offers, chosen after an open failed")).toBe(true);
});

test("a turn's result shown after a model was taken is a situation the coverage counts", () => {
  const trace: Trace = [
    ...OPENED,
    setModel("d-2", ARGON_NAME),
    { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: undefined },
    answer("d-2"),
    result(null),
    SETTLED,
  ];
  expect(configSituationsOf(trace).has("a turn's result after a model was taken")).toBe(true);
});

test("a result naming the launch model while the agy that was asked for none holds the roster's is caught", () => {
  const openedWithoutModel: Trace = [
    INITIALIZE,
    { kind: "opened", launch: 0 },
    answer("d-1"),
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    frame(
      wireObject([
        ["type", "result"],
        ["subtype", "success"],
        ["user_message_uuid", "user-1"],
        ["is_error", false],
        ["modelUsage", { [ARGON_NAME]: {} }],
      ]),
    ),
    SETTLED,
  ];
  expect(verdictsOf(openedWithoutModel)).toEqual([
    ["a line naming a model the running agy does not hold", "frame 6", false],
  ]);
});
