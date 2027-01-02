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
const HIDDEN = "an error leaving out agy's refusal of effort while running";

function effort(id: string, effortLevel: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "apply_flag_settings", settings: { effortLevel } } };
}
function effortLow(id: string): TraceEvent {
  return effort(id, "low");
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
  option: "effort",
  value: "low",
  refusal: REFUSED,
};
const CLOSE: readonly TraceEvent[] = [{ kind: "input_closed" }, { kind: "closed", launch: 0 }];

test("a generic close hides precisely the delivered refusals left unaccounted for by change replies", () => {
  const reported = refusal("d-3", `agy refused: ${REFUSED}`);
  const closing: Trace = [
    { kind: "closed", launch: 0 },
    { kind: "open_held", launch: 1 },
    { kind: "input_closed" },
  ];
  const next = effortLow("d-3");
  const missing: ReturnType<typeof hiddenOf> = [[HIDDEN, "d-2"]];
  const rows: readonly [string, Trace, string, typeof missing][] = [
    ["delivered", [REFUSAL, ...CLOSE], "d-2", missing],
    ["a read repeats the reason", [getSettings("d-3"), REFUSAL, reported, ...CLOSE], "d-2", missing],
    [
      "the prior change already reported the only refusal",
      [next, REFUSAL, refusal("d-2", `agy refused: ${REFUSED}`), ...CLOSE],
      "d-3",
      [],
    ],
    [
      "sequential, one reply for two refusals",
      [REFUSAL, next, { ...REFUSAL }, reported, ...CLOSE],
      "d-2",
      missing,
    ],
    [
      "overlapping, one reply for two refusals",
      [next, REFUSAL, { ...REFUSAL }, reported, ...CLOSE],
      "d-2",
      missing,
    ],
    [
      "sent again once the refusal was answered without its reason",
      [REFUSAL, refusal("d-2", "generic error"), effortLow("d-2"), ...CLOSE],
      "d-2",
      missing,
    ],
    ["replacement opening", closing, "d-2", []],
    ["replacement opening after refusal", [REFUSAL, ...closing], "d-2", missing],
  ];
  for (const [label, events, id, hidden] of rows) {
    const trace = closedAfter([effortLow("d-2"), ...events, refusal(id, CLOSED_UNANSWERED)]);
    expect(hiddenOf(trace), label).toEqual(hidden);
  }
});

test("a model agy offers, refused for a reason of agy's as the session closes on another start, is not excused", () => {
  const trace = closedAfter([
    { kind: "open_held", launch: 1 },
    setNeon("d-2"),
    { kind: "input_closed" },
    refusal("d-2", "agy refused: not today"),
  ]);
  const taken = violationsOf(trace, { isEnd: true }).filter(({ invariant }) =>
    invariant.includes("is taken"),
  );
  expect(taken.map(({ about }) => about)).toEqual(["d-2"]);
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

test("only another model pick's reply can account for the failure to start before close", () => {
  const failed = setNeon("d-2");
  const carried = [refusal("d-3", START_FAILURE)];
  expect(hiddenOf(startFailedThenClosed([failed], []))).toEqual([[START_HIDDEN, "d-2"]]);
  expect(hiddenOf(startFailedThenClosed([failed, getSettings("d-3")], carried))).toEqual([
    [START_HIDDEN, "d-2"],
  ]);
  expect(hiddenOf(startFailedThenClosed([failed, setNeon("d-3")], carried))).toEqual([]);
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

const REOPENED: Trace = [
  { kind: "opened", launch: 1 },
  { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
];
const REOPENED_CLOSE: Trace = [
  { kind: "input_closed" },
  { kind: "closed", launch: 1 },
  refusal("d-2", CLOSED_UNANSWERED),
];
const HIGH = effort("d-2", "high");
const MODEL = setNeon("d-2");
/** The `agy` a change starts refuses the effort it was started with, which the change did not ask for. */
const INHERITED: Trace = [...REOPENED, { ...REFUSAL, launch: 1 }];
const REUSED: readonly (readonly [string, Trace, ReturnType<typeof hiddenOf>])[] = [
  ["model resend", [MODEL, ...INHERITED, { ...MODEL }, answer("d-2"), ...REOPENED_CLOSE], []],
  [
    "higher effort resend",
    [
      HIGH,
      ...INHERITED,
      { kind: "config", launch: 1, option: "effort", value: "high", refusal: undefined },
      { ...HIGH },
      answer("d-2"),
      ...REOPENED_CLOSE,
    ],
    [],
  ],
  [
    "read sharing an id",
    [
      getSettings("d-2"),
      { kind: "start_failed" },
      MODEL,
      refusal("d-2", START_FAILURE),
      ...REOPENED,
      ...REOPENED_CLOSE,
    ],
    [],
  ],
  [
    "higher effort refused using the inherited reason",
    [HIGH, ...INHERITED, refusal("d-2", `agy refused: ${REFUSED}`)],
    [["an error naming no reason of agy's", "d-2"]],
  ],
];

test("another change's or launch's refusal neither excuses nor explains a change's error, even on a reused id", () => {
  for (const resends of [["d-4"], ["d-2"], ["d-2", "d-2"]]) {
    const trace = xenonEffortThenNeon([
      ...resends.flatMap(
        (id): Trace => [effortLow(id), { ...REFUSAL, launch: 2 }, refusal(id, `agy refused: ${REFUSED}`)],
      ),
      { kind: "input_closed" },
      { kind: "closed", launch: 2 },
      refusal("d-2", CLOSED_UNANSWERED),
    ]);
    expect(hiddenOf(trace), resends.join(" then ")).toEqual([[HIDDEN, "d-2"]]);
  }
  for (const [label, events, expected] of REUSED) {
    const trace = closedAfter([{ kind: "exited", launch: 0 }, ...events]);
    expect(hiddenOf(trace), label).toEqual(expected);
  }
});

function getSettings(id: string): TraceEvent {
  return { kind: "control", id, request: { subtype: "get_settings" } };
}
