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

test("a read repeating agy's words answers for no change, so the close's fallback still hides the reason", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    getSettings("d-3"),
    REFUSAL,
    refusal("d-3", `agy refused: ${REFUSED}`),
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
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

test("one reply carrying agy's words accounts for one refusal, not for the two given while two changes waited", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    effortLow("d-3"),
    REFUSAL,
    { ...REFUSAL },
    refusal("d-3", `agy refused: ${REFUSED}`),
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

/*
 * A change's own attempt that failed before a later launch the close ended: `agy` could not be started for a model
 * pick, or the open an effort change started was refused on the model it opened with. The close of the later launch
 * does not account for that failure, nor does a later refusal of the same effort another change carries.
 */

const START_HIDDEN = "an error leaving out why agy could not start";
const START_FAILURE = "agy could not be started";
const XENON_ID = "gem-4-xenon";

/** An open of launch `launch` on Xenon, which the roster does not offer: `agy` refuses its model. */
function xenonRefused(launch: number): TraceEvent {
  return {
    kind: "config",
    launch,
    option: "model",
    value: XENON_ID,
    refusal: `model ${XENON_ID} is not offered`,
  };
}

function setNeon(id: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "set_model", model: OFFERED_MODELS[0]?.desktop ?? "" } };
}

/** `agy` exits, a model pick finds it cannot be started, and a later pick starts launch 1, which the close ends. */
function startFailedThenClosed(waiting: readonly TraceEvent[], answered: readonly TraceEvent[]): Trace {
  return closedAfter([
    { kind: "exited", launch: 0 },
    ...waiting,
    { kind: "start_failed" },
    ...answered,
    setNeon("d-4"),
    { kind: "opened", launch: 1 },
    { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
    answer("d-4"),
    { kind: "input_closed" },
    { kind: "closed", launch: 1 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
}

test("a pick that found agy could not be started, answered by a later launch's close, hides the failure", () => {
  expect(hiddenOf(startFailedThenClosed([setNeon("d-2")], []))).toEqual([[START_HIDDEN, "d-2"]]);
});

test("a pick waiting while another's start failed, which that one's reply carried, is cut off by the close", () => {
  const trace = startFailedThenClosed([setNeon("d-2"), setNeon("d-3")], [refusal("d-3", START_FAILURE)]);
  expect(hiddenOf(trace)).toEqual([]);
});

/** Open fails on Xenon, `d-2` effort fails on Xenon, `d-3` switches to Neon on launch 2, then `tail` runs. */
function xenonEffortThenNeon(tail: readonly TraceEvent[]): Trace {
  return [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    { kind: "opened", launch: 0 },
    xenonRefused(0),
    { kind: "closed", launch: 0 },
    answer("d-1"),
    effortLow("d-2"),
    { kind: "opened", launch: 1 },
    xenonRefused(1),
    { kind: "closed", launch: 1 },
    setNeon("d-3"),
    { kind: "opened", launch: 2 },
    { kind: "config", launch: 2, option: "model", value: NEON_ID, refusal: undefined },
    answer("d-3"),
    ...tail,
  ];
}

test("an effort whose open was refused on its model is not excused by a later refusal of the effort on another", () => {
  const trace = xenonEffortThenNeon([
    effortLow("d-4"),
    { ...REFUSAL, launch: 2 },
    refusal("d-4", `agy refused: ${REFUSED}`),
    { kind: "input_closed" },
    { kind: "closed", launch: 2 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

/*
 * The review of #444, round four: a read of the settings carries no change's reason, even when it repeats one; a
 * request sent again under the id of one still waiting owes its own answer, so what either waited through counts for
 * both; and a refusal `agy` held and ended without giving never reached the translator, so it is no reason owed.
 */

function getSettings(id: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "get_settings" } };
}

test("a read repeating why agy could not start carries no change's reason: the pick the close answered hides it", () => {
  const trace = startFailedThenClosed([setNeon("d-2"), getSettings("d-3")], [refusal("d-3", START_FAILURE)]);
  expect(hiddenOf(trace)).toEqual([[START_HIDDEN, "d-2"]]);
});

test("an effort sent again under its id leaves the first one's refused open owed, though another reply came", () => {
  const trace = xenonEffortThenNeon([
    effortLow("d-2"),
    { ...REFUSAL, launch: 2 },
    refusal("d-2", `agy refused: ${REFUSED}`),
    { kind: "input_closed" },
    { kind: "closed", launch: 2 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

test("a refusal agy held and ended without giving never reached the translator: the close's answer hides nothing", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    { ...REFUSAL, isHeld: true },
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([]);
});

test("a staggered chain of three resends under one id still owes the first request's refused open", () => {
  const trace = xenonEffortThenNeon([
    effortLow("d-2"),
    { ...REFUSAL, launch: 2 },
    refusal("d-2", `agy refused: ${REFUSED}`),
    effortLow("d-2"),
    { ...REFUSAL, launch: 2 },
    refusal("d-2", `agy refused: ${REFUSED}`),
    { kind: "input_closed" },
    { kind: "closed", launch: 2 },
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});

test("an undelivered held refusal does not excuse a later start failure whose error hides why agy failed", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    { ...REFUSAL, isHeld: true },
    { kind: "exited", launch: 0 },
    { kind: "start_failed" },
    refusal("d-2", `agy refused: ${REFUSED}`),
  ]);
  expect(hiddenOf(trace)).toEqual([[START_HIDDEN, "d-2"]]);
});

test("overlapping model picks under one id are not faulted for an inherited effort refused when the model opened", () => {
  const trace = closedAfter([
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
  const trace = closedAfter([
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

test("reusing an id after every earlier request under it was answered starts a separate close-check group", () => {
  const trace = closedAfter([
    effortLow("d-2"),
    REFUSAL,
    refusal("d-2", "generic error"),
    effortLow("d-2"),
    ...CLOSE,
    refusal("d-2", CLOSED_UNANSWERED),
  ]);
  // Only the first request hid REFUSAL; the later reuse after it answered saw no refusal of its own.
  expect(hiddenOf(trace)).toEqual([[HIDDEN, "d-2"]]);
});
