import { expect, test } from "bun:test";
import { OFFERED_MODELS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, refusal } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { CLOSED_UNANSWERED } from "./acp-control.policy.ts";

/*
 * Reused request ids, undelivered held refusals, and inherited initial-effort refusals in the session model's
 * refusal-reason check (`_acp-session-config-checks.ts`).
 */

const NEON_ID: string = OFFERED_MODELS[0]?.upstream ?? "";
const XENON_ID = "gem-4-xenon";
const REFUSED = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const HIDDEN = "an error leaving out agy's refusal of effort while running";
const START_FAILURE = "agy could not be started";
const REFUSAL: TraceEvent = {
  kind: "config",
  launch: 0,
  option: "effort",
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

/** An `agy` opened with a model it does not offer. */
function xenonRefused(launch: number): TraceEvent {
  const why = `model ${XENON_ID} is not offered`;
  return { kind: "config", launch, option: "model", value: XENON_ID, refusal: why };
}

const ANSWERED_BEFORE_REUSE: Trace = afterNeonOpen([
  effort("d-2", "low"),
  REFUSAL,
  refusal("d-2", "generic error"),
  effort("d-2", "low"),
  ...CLOSE,
  refusal("d-2", CLOSED_UNANSWERED),
]);

/** The first request under d-2 is never answered; two resends of it are, with agy's own reason. */
const OPEN_THROUGH_REUSE: Trace = [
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

test("a reused id starts a close-check group of its own only once every earlier request under it was answered", () => {
  expect(hiddenOf(ANSWERED_BEFORE_REUSE)).toEqual([[HIDDEN, "d-2"]]);
  expect(hiddenOf(OPEN_THROUGH_REUSE)).toEqual([[HIDDEN, "d-2"]]);
});

const REOPENED: Trace = [
  { kind: "opened", launch: 1 },
  { kind: "config", launch: 1, option: "model", value: NEON_ID, refusal: undefined },
];

test("refusals on a prior read or inherited effort cannot explain a different change's error", () => {
  const inherited: Trace = [...REOPENED, { ...REFUSAL, launch: 1 }];
  const close: Trace = [
    { kind: "input_closed" },
    { kind: "closed", launch: 1 },
    refusal("d-2", CLOSED_UNANSWERED),
  ];
  const high = effort("d-2", "high");
  const model = setNeon("d-2");
  const rows: readonly [string, Trace, ReturnType<typeof hiddenOf>][] = [
    ["model resend", [model, ...inherited, { ...model }, answer("d-2"), ...close], []],
    [
      "higher effort resend",
      [
        high,
        ...inherited,
        { kind: "config", launch: 1, option: "effort", value: "high", refusal: undefined },
        { ...high },
        answer("d-2"),
        ...close,
      ],
      [],
    ],
    [
      "read sharing an id",
      [
        getSettings("d-2"),
        { kind: "start_failed" },
        model,
        refusal("d-2", START_FAILURE),
        ...REOPENED,
        ...close,
      ],
      [],
    ],
    [
      "higher effort refused using the inherited reason",
      [high, ...inherited, refusal("d-2", `agy refused: ${REFUSED}`)],
      [["an error naming no reason of agy's", "d-2"]],
    ],
  ];
  for (const [label, events, expected] of rows) {
    const trace = afterNeonOpen([{ kind: "exited", launch: 0 }, ...events]);
    expect(hiddenOf(trace), label).toEqual(expected);
  }
});
