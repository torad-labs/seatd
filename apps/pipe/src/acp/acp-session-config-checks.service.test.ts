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

/** An effort sent, replaced, then sent again under its id to a model without it, with the answers to its two copies. */
function effortSentTwice(...answers: readonly [TraceEvent, TraceEvent]): Trace {
  const effort = (id: string, effortLevel: string): TraceEvent => ({
    kind: "control",
    id,
    request: { subtype: "apply_flag_settings", settings: { effortLevel } },
  });
  return [
    ...OPENED,
    effort("d-2", "max"),
    { kind: "config", launch: 0, option: "effort", value: "max", refusal: undefined },
    setModel("d-3", ARGON_NAME),
    { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: undefined },
    effort("d-4", "low"),
    { kind: "config", launch: 0, option: "effort", value: "low", refusal: undefined },
    effort("d-2", "max"),
    ...answers,
    answer("d-3"),
    answer("d-4"),
    SETTLED,
  ];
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

test("an error must carry the running agent's own model refusal, even with no model configured at open", () => {
  const rejection: Trace = [
    setModel("d-2", UNOFFERED_MODEL),
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
  ];
  const reported = refusal("d-2", `agy refused: ${XENON_REFUSED}`);
  const hidden = refusal("d-2", "session closed before agy answered");
  const noInitialModel: Trace = [INITIALIZE, { kind: "opened", launch: 0 }, answer("d-1")];
  for (const [label, opened] of Object.entries({ configured: OPENED, noInitialModel })) {
    expect(verdictsOf([...opened, ...rejection, reported, SETTLED]), label).toEqual([]);
    expect(verdictsOf([...opened, ...rejection, hidden, SETTLED]), label).toEqual([
      ["an error leaving out agy's refusal of model while running", "d-2", false],
    ]);
  }
});

const REJECTED_DURING_REOPEN: Trace = [
  ...OPENED,
  { kind: "exited", launch: 0 },
  { kind: "open_held", launch: 1 },
  setModel("d-2", UNOFFERED_MODEL),
  { kind: "open_released", launch: 1 },
  { kind: "opened", launch: 1 },
  { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
  { kind: "config", launch: 1, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
  answer("d-2"),
];

test("the checker holds each accepted model change to the live setting, even across a delayed open", () => {
  const mismatch = "a model answered as taken that agy does not hold";
  const cases: readonly [string, Trace, string, readonly string[]][] = [
    ["live", OPENED, "d-2", []],
    ["rejected during reopen", REJECTED_DURING_REOPEN, "d-3", ["d-2"]],
  ];
  for (const [label, prefix, id, earlier] of cases) {
    const trace = [...prefix, setModel(id, ARGON_NAME), answer(id), SETTLED];
    expect(verdictsOf(trace), label).toEqual([...earlier, id].map((request) => [mismatch, request, false]));
  }

  // A change a later one replaced before its answer claims nothing, unless agy never took the later one.
  const neonName = OFFERED_MODELS[0]?.desktop ?? "";
  const answeredTogether = (refused: string | undefined): Trace => [
    ...OPENED,
    setModel("d-3", neonName),
    { kind: "config", launch: 0, option: "model", value: NEON_ID, refusal: undefined },
    setModel("d-4", ARGON_NAME),
    { kind: "config", launch: 0, option: "model", value: ARGON_ID, refusal: refused },
    answer("d-3"),
    answer("d-4"),
    SETTLED,
  ];
  expect(aboutOf(answeredTogether(undefined), "d-3")).toEqual([]);
  expect(aboutOf(answeredTogether(XENON_REFUSED), "d-4")).toEqual([
    ["a model answered as taken that agy does not hold", "d-4", false],
  ]);

  // Of two copies under one id, the first was taken and the later refused, in whichever order they are answered.
  // Both taken, the later claims an effort agy gave up before that copy was sent.
  const laterRefused = refusal("d-2", `${ARGON_ID} has no "max" effort (available: low, medium)`);
  expect(aboutOf(effortSentTwice(laterRefused, answer("d-2")), "d-2")).toEqual([]);
  expect(aboutOf(effortSentTwice(answer("d-2"), answer("d-2")), "d-2")).toEqual([
    ["an effort answered as taken that agy does not hold", "d-2", false],
  ]);
});

test("a pre-initialize change is excused as a launch flag only when answered before the refused open", () => {
  const change = setModel("d-2", UNOFFERED_MODEL);
  const open: Trace = [
    INITIALIZE,
    { kind: "opened", launch: 0 },
    { kind: "config", launch: 0, option: "model", value: XENON_ID, refusal: XENON_REFUSED },
    { kind: "closed", launch: 0 },
  ];
  const end = [refusal("d-1", `agy refused: ${XENON_REFUSED}`), SETTLED];
  expect(verdictsOf([change, answer("d-2"), ...open, ...end])).toEqual([
    ["a change answered before initialize, which agy then refused", "d-2", true],
  ]);
  expect(aboutOf([change, ...open, answer("d-2"), ...end], "d-2")).toEqual([
    ["a change answered while no agy held settings, which agy then refused", "d-2", false],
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

test("results must name the model agy holds, not the launch flag or a stale accepted choice", () => {
  const absent: Trace = [INITIALIZE, { kind: "opened", launch: 0 }, answer("d-1")];
  const relaunched: Trace = [
    ...OPENED,
    { kind: "exited", launch: 0 },
    setModel("d-2", ARGON_NAME),
    answer("d-2"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
  ];
  const wrong = "a line naming a model the running agy does not hold";
  const resultOn = (prefix: Trace, launch: number): Trace => [
    ...prefix,
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch, prompt: 1, message: "user-1" },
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
  expect(verdictsOf(resultOn(absent, 0))).toEqual([[wrong, "frame 6", false]]);
  expect(verdictsOf(resultOn(relaunched, 1)).filter(([subject]) => subject === wrong)).toEqual([
    [wrong, "frame 12", false],
  ]);
});

test("a settings read naming a model agy refused, after agy took another, is caught", () => {
  const trace: Trace = [
    ...REJECTED_DURING_REOPEN,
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
    { kind: "config", launch: 0, option: "effort", value: "low", refusal: "not offered" },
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
