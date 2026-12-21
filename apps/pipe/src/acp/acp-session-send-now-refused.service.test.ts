import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, echo, refusal, result } from "./_acp-model-trace-lines.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { RETURNED_SEND_NOW_REGRESSIONS } from "./_acp-session-model-returned-send-now-regressions.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";
import { SEND_NOW_ROWS } from "./acp-send-now.policy.ts";
import type { SendNowDecision, SendNowPair, SendNowRows } from "./acp-send-now.types.ts";

/*
 * The Send now checker on a steer `agy` was shown and then refused unread: the steer waits in the queue again, in the
 * order sent, and a message sent now goes ahead of it unless a change it may not pass (of mode, model or effort) still
 * waits between them. A `too_late` behind it is judged at the press by that, never by where the steer runs later, which
 * the answer itself decides. A change of model or effort the session began serving waits no more, though `agy` may
 * not have it yet and Desktop is still owed its answer; an answered change holds nothing (the reviews of #433).
 */

const OPENED: TraceEvent = { kind: "opened", launch: 0 };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const TOO_LATE = "it was answered too late while it was the next message to run";
const MODE: TraceEvent = {
  kind: "control",
  id: "d-mode",
  request: wireObject([
    ["subtype", "set_permission_mode"],
    ["mode", "default"],
  ]),
};
/** The model offered beside the one the session starts on, by its Desktop name. */
const ARGON_DESKTOP = "claude-antigravity--gem-4-argon";
type ControlEvent = Extract<TraceEvent, { readonly kind: "control" }>;
const MODEL_CHANGE: ControlEvent = {
  kind: "control",
  id: "d-model",
  request: wireObject([
    ["subtype", "set_model"],
    ["model", ARGON_DESKTOP],
  ]),
};
const EFFORT_CHANGE: ControlEvent = {
  kind: "control",
  id: "d-effort",
  request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
};
/** `agy` is asked for `value` of `option`, its answer not given yet. */
function asked(option: string, value: string): TraceEvent {
  return { kind: "config", launch: 0, option, value, refusal: undefined };
}
/** A `servedAt` that stands for "right after the change was sent"; `servedAtOnce` puts in where that is. */
const AT_ONCE = -1;
/** A `servedAt` past every event here: the change is served only after the press. */
const LATER: number = Number.MAX_SAFE_INTEGER;
function served(change: ControlEvent, servedAt: number = AT_ONCE): TraceEvent {
  return { ...change, servedAt };
}
function servedAtOnce(trace: readonly TraceEvent[]): Trace {
  return trace.map((event: TraceEvent, at: number): TraceEvent => {
    if (event.kind === "control" && event.servedAt === AT_ONCE) {
      return { ...event, servedAt: at + 1 };
    }
    return event;
  });
}
/** An effort change the session refuses without asking `agy`: settings naming a key beside the effort. */
const EFFORT_REFUSED_UNASKED: TraceEvent = {
  kind: "control",
  id: "d-refused",
  request: { subtype: "apply_flag_settings", settings: { effortLevel: "high", unexpected: true } },
};
/** The prompts after the refused steer's: the next give, and the one after it. */
const GIVEN_AGAIN = 3;
const AFTER_IT = 4;

function subjectsOf(trace: Trace): readonly string[] {
  return sendNowViolations(trace).map((violation) => violation.subject);
}

/** user-1's turn runs, user-2 is steered into it, shown, and refused (`isRead`: after `agy` read it). */
function steerRefused(isRead: boolean): readonly TraceEvent[] {
  const read: TraceEvent[] = [];
  if (isRead) {
    read.push({ kind: "read", launch: 0, prompt: 2, isCut: false });
  }
  return [
    OPENED,
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    echo("user-2"),
    ...read,
    { kind: "prompt_end", prompt: 2, ending: "refused" },
  ];
}

/** user-3 is sent later, and Send now on it is answered too late; `between` comes before it. */
function pressedTooLate(between: readonly TraceEvent[]): readonly TraceEvent[] {
  return [
    ...between,
    { kind: "user", uuid: "user-3", priority: "later" },
    {
      kind: "control",
      id: "d-1",
      request: wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", "user-3"],
        ["priority", "now"],
      ]),
    },
    answer("d-1", { outcome: "too_late" }),
  ];
}

/** user-1's turn ends, then user-2 and user-3 run in their own turns, in that order. */
const THEN_IN_ORDER: readonly TraceEvent[] = [
  { kind: "prompt_end", prompt: 1, ending: "done" },
  result("user-1"),
  { kind: "prompt", launch: 0, prompt: GIVEN_AGAIN, message: "user-2" },
  { kind: "prompt_end", prompt: GIVEN_AGAIN, ending: "done" },
  result("user-2"),
  { kind: "prompt", launch: 0, prompt: AFTER_IT, message: "user-3" },
  { kind: "prompt_end", prompt: AFTER_IT, ending: "done" },
  result("user-3"),
  SETTLED,
];

test.each([
  ["a mode change still waiting between them holds it behind the steer: right", false, [MODE], []],
  [
    "with nothing between them it goes ahead of the steer: wrong, however late the steer runs",
    false,
    [],
    [TOO_LATE],
  ],
  [
    "a mode change answered before the press holds nothing: wrong",
    false,
    [MODE, answer("d-mode")],
    [TOO_LATE],
  ],
  ["a model change still waiting its turn holds it behind the steer: right", false, [MODEL_CHANGE], []],
  [
    "a model change the session began serving, its answer still owed, holds nothing: wrong",
    false,
    [served(MODEL_CHANGE)],
    [TOO_LATE],
  ],
  [
    "an effort change agy was already sent, its answer still owed, holds nothing: wrong",
    false,
    [served(EFFORT_CHANGE), asked("thought_level", "high")],
    [TOO_LATE],
  ],
  [
    "a model change served only after the press, an open asking the model held before, still holds it: right",
    false,
    [served(MODEL_CHANGE, LATER), asked("model", "gemini-4-neon")],
    [],
  ],
  [
    "an effort change answered without agy holds nothing, nor keeps a later one served from counting: wrong",
    false,
    [
      EFFORT_REFUSED_UNASKED,
      refusal("d-refused", "apply_flag_settings: only effortLevel is served"),
      served(EFFORT_CHANGE),
      asked("thought_level", "high"),
    ],
    [TOO_LATE],
  ],
  [
    "a steer agy read before refusing it was taken, so a mode change excuses nothing: wrong",
    true,
    [MODE],
    [TOO_LATE],
  ],
] as const)(
  "Send now answered too_late behind a shown steer refused: %s",
  (_name, isRead, between, expected) => {
    const trace = servedAtOnce([...steerRefused(isRead), ...pressedTooLate(between), ...THEN_IN_ORDER]);
    expect(subjectsOf(trace)).toEqual(expected);
  },
);

const USER: ModelOp = { kind: "user" };
/** A steer refused while user-1's turn runs, with no change queued after it, then Send now on a message sent later. */
const NO_BARRIER: readonly ModelOp[] = [
  USER,
  USER,
  { kind: "finish", end: "end_turn" },
  USER,
  { kind: "finish", end: "failed" },
  { kind: "user", priority: "later" },
  { kind: "send_now", pick: 0 },
];
/** The Send now table with a free message during a turn answered too late, every other row as written. */
const FREE_TOO_LATE: SendNowRows = SEND_NOW_ROWS.map(
  ([pair, decision]): readonly [SendNowPair, SendNowDecision] => {
    if (pair === "busy:free") {
      return [pair, "too-late"];
    }
    return [pair, decision];
  },
);

test("the model holds the table's row: free behind a refused steer is applied, and a too_late there is reported", async () => {
  const [barred] = RETURNED_SEND_NOW_REGRESSIONS;
  const tooLateOf = async (rows?: SendNowRows): Promise<readonly string[]> =>
    unexcused(await runModel(NO_BARRIER, barred?.flags, rows)).filter((found) => found.includes(TOO_LATE));
  expect(await tooLateOf()).toEqual([]);
  expect(await tooLateOf(FREE_TOO_LATE)).toHaveLength(1);
});

/** A steer refused, then a change sent to an `agy` that holds its answer, then Send now on a message sent later. */
function changeInFlight(change: ModelOp): readonly ModelOp[] {
  return [
    ...NO_BARRIER.slice(0, -2),
    { kind: "slow_open", isSlow: true },
    change,
    { kind: "user", priority: "later" },
    { kind: "send_now", pick: 0 },
    { kind: "deliver" },
  ];
}

const MODEL_OP: ModelOp = { kind: "set_model", isOffered: true, pick: 1 };
const EFFORT_OP: ModelOp = { kind: "effort", level: "high" };

test("a refused steer pressed itself was waiting even if it failed without another give", () => {
  const press = pressedTooLate([])
    .slice(1)
    .map((event): TraceEvent => {
      if (event.kind === "control") {
        return {
          ...event,
          request: wireObject([...Object.entries(event.request), ["message_uuid", "user-2"]]),
        };
      }
      return event;
    });
  expect(subjectsOf([...steerRefused(false), ...press, result("user-2", true), SETTLED])).toContain(TOO_LATE);
});

function takenForOpen(change: ModelOp): readonly ModelOp[] {
  return [
    ...NO_BARRIER.slice(0, -2),
    { kind: "slow_open", isSlow: true },
    { kind: "exit" },
    change,
    ...NO_BARRIER.slice(-2),
    { kind: "deliver" },
  ];
}

test.each([
  ["model change after the steer was taken for open", takenForOpen(MODEL_OP)],
  ["effort change after the steer was taken for open", takenForOpen(EFFORT_OP)],
  ["model change already sent to agy", changeInFlight(MODEL_OP)],
  ["effort change already sent to agy", changeInFlight(EFFORT_OP)],
] as const)("a %s is no barrier: a too_late behind the refused steer is reported", async (_name, ops) => {
  const [barred] = RETURNED_SEND_NOW_REGRESSIONS;
  const tooLateOf = async (rows?: SendNowRows): Promise<readonly string[]> =>
    unexcused(await runModel(ops, barred?.flags, rows)).filter((found) => found.includes(TOO_LATE));
  expect(await tooLateOf()).toEqual([]);
  expect(await tooLateOf(FREE_TOO_LATE)).toHaveLength(1);
});
