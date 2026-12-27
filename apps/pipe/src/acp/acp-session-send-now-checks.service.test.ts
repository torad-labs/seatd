import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, endedWithNone, result, sendNow } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import type { PressQueue } from "./acp-send-now.types.ts";

/*
 * The Send now checker's own branches, each held by a hand-built trace that breaks it and one beside it that does not:
 * a turn open as Desktop was answered `applied` that ends unstopped, followed by the turn and not by the `agy` holding
 * it; the table's one exception, a turn that ends on its own while the moved message's hooks still decide; and
 * `too_late` on the message that was next to run.
 */

const OPENED: TraceEvent = { kind: "opened", launch: 0 };
const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const LATER_2: TraceEvent = { kind: "user", uuid: "user-2", priority: "later" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const CANCEL: TraceEvent = { kind: "cancel", launch: 0 };

/** The queue as Send now is pressed, no message in it stopped or withdrawn. */
function waiting(queue: readonly string[], taken?: string): { readonly atPress: PressQueue } {
  return { atPress: { queue, taken, stopped: [], withdrawn: [] } };
}

/** `agy` begins a turn of its own through the driver, with no Desktop turn open. */
const OWN_TURN: TraceEvent = { kind: "update", launch: 0, update: "tool_call" };
/** Desktop's Stop, and its answer. */
const STOP: readonly TraceEvent[] = [
  { kind: "control", id: "d-stop", request: { subtype: "interrupt" } },
  answer("d-stop"),
];

function hooks(isDeciding: boolean): TraceEvent {
  return { kind: "hooks", uuid: "user-2", isDeciding };
}

/** `user-2`, moved by an `applied` Send now while `user-1`'s turn ran, given after that turn ended unstopped. */
function unstopped(beforeAnswer: readonly TraceEvent[], afterEnd: readonly TraceEvent[]): Trace {
  return [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    ...beforeAnswer,
    ...sendNow("applied"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    ...afterEnd,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
}

function subjectsOf(trace: Trace): readonly string[] {
  return sendNowViolations(trace).map((violation) => violation.subject);
}

test("an applied Send now whose turn ends unstopped is reported, a joined opener or not, unless the moved message's hooks still decide", () => {
  const joinedOpener: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    ...sendNow("applied"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2", joined: ["user-1"] },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(subjectsOf(joinedOpener)).toEqual(["the work it was pressed in was not stopped"]);
  expect(subjectsOf(unstopped([], []))).toEqual(["the work it was pressed in was not stopped"]);
  expect(subjectsOf(unstopped([hooks(true)], [hooks(false)]))).toEqual([]);
});

test("the stop is owed to the turn, even while agy is opened again to be given that turn's prompt", () => {
  const reopened = (turnAgain: readonly TraceEvent[]): Trace => [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    ...sendNow("applied"),
    { kind: "opened", launch: 1 },
    ...turnAgain,
    { kind: "prompt", launch: 1, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const given: TraceEvent = { kind: "prompt", launch: 1, prompt: 2, message: "user-1" };
  const ended: TraceEvent = { kind: "prompt_end", prompt: 2, ending: "done" };
  expect([
    subjectsOf(reopened([given, ended, result("user-1")])),
    subjectsOf(reopened([given, { kind: "cancel", launch: 1 }, ended, result("user-1")])),
  ]).toEqual([["the work it was pressed in was not stopped"], []]);
});

test("too_late on the message next to run is reported, and on one waiting behind another message is not", () => {
  const next: Trace = [OPENED, USER_1, PROMPT_1, LATER_2, ...sendNow("too_late"), SETTLED];
  const behind: Trace = [OPENED, USER_1, LATER_2, ...sendNow("too_late"), SETTLED];
  // `user-0`, steered into the turn, is given to `agy` and not yet read: Desktop still shows it before `user-2`.
  const behindUnread: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    { kind: "user", uuid: "user-0" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-0" },
    LATER_2,
    ...sendNow("too_late"),
    SETTLED,
  ];
  // Nothing runs and no `agy` is open, but the queue shows that the runner has not taken it.
  const untaken: Trace = [USER_1, ...sendNow("too_late", "user-1", waiting(["user-1"])), SETTLED];
  // `user-1` was given to an `agy` that is lost, and waits in the queue again.
  const back: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    ...sendNow("too_late", "user-1", waiting(["user-1"])),
    SETTLED,
  ];
  const tooLate = "it was answered too late while it was the next message to run";
  expect([next, behind, behindUnread, untaken, back].map(subjectsOf)).toEqual([
    [tooLate],
    [],
    [],
    [tooLate],
    [tooLate],
  ]);
});

test("a Stop during a turn agy began itself leaves the messages waiting to run, so Send now behind them is not too late", () => {
  const stopOwn: Trace = [
    OPENED,
    OWN_TURN,
    USER_1,
    LATER_2,
    ...STOP,
    { kind: "user", uuid: "user-3" },
    ...sendNow("too_late", "user-3"),
    SETTLED,
  ];
  const stopIdle: Trace = [
    OPENED,
    USER_1,
    LATER_2,
    ...STOP,
    { kind: "user", uuid: "user-3" },
    ...sendNow("too_late", "user-3"),
    SETTLED,
  ];
  expect([stopOwn, stopIdle].map(subjectsOf)).toEqual([
    [],
    ["it was answered too late while it was the next message to run"],
  ]);
});

// The runner had one message out of the queue as Send now promoted
// user-3. Only that message may join the turn ahead of the mode change.
function yielded(taken: string, isSeparate = false, servedAt?: number): Trace {
  const queue = ["user-2", { control: "mode" }, "user-3"];
  return [
    OPENED,
    USER_1,
    { kind: "user", uuid: "user-2" },
    {
      kind: "control",
      id: "mode",
      request: { subtype: "set_permission_mode" },
      ...(servedAt !== undefined && { servedAt }),
    },
    { kind: "user", uuid: "user-3" },
    ...sendNow("applied", "user-3", { atPress: { queue, taken, stopped: [], withdrawn: [] } }),
    { kind: "prompt", launch: 0, prompt: 1, message: "user-2" },
    ...[result("user-2")].filter(() => isSeparate),
    { kind: "prompt", launch: 0, message: "user-1", prompt: 2 },
    ...[result("user-2")].filter(() => !isSeparate),
    ...[result("user-1")].filter(() => isSeparate),
    answer("mode"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-3" },
    result("user-3"),
    SETTLED,
  ];
}

test("a message the runner had taken may go first only if its turn is stopped, however that turn ends", () => {
  const first = (isStopped: boolean, pressed = waiting(["user-2"], "user-1")): Trace => [
    OPENED,
    USER_1,
    LATER_2,
    ...sendNow("applied", "user-2", pressed),
    PROMPT_1,
    ...[CANCEL].filter(() => isStopped),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const wentAhead = ["a waiting message went ahead of it"];
  const steers = [
    yielded("user-1"),
    yielded("another"),
    yielded("user-1", true),
    yielded("user-1", false, 1),
  ];
  expect(steers.map(subjectsOf)).toEqual([[], wentAhead, wentAhead, wentAhead]);
  const untaken = first(true, waiting(["user-1", "user-2"]));
  const isItselfTaken = first(true, waiting(["user-1"], "user-2"));
  const runs = [first(true), first(false), untaken, isItselfTaken];
  const expected = [[], wentAhead, wentAhead, wentAhead];
  expect(runs.map(subjectsOf)).toEqual(expected);
  expect(runs.map((run) => subjectsOf(endedWithNone(run, "user-1", "user-2")))).toEqual(expected);
});

test("an opening message lost with agy is taken while its turn gives it again; a steer of a turn agy failed waits again", () => {
  const givenInItsTurn: Trace = [
    OPENED,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-2" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "opened", launch: 1 },
    ...sendNow("too_late"),
    { kind: "prompt", launch: 1, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const failedSteerNext: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "refused" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    result("user-1", true),
    ...sendNow("too_late"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect([subjectsOf(givenInItsTurn), subjectsOf(failedSteerNext)]).toEqual([
    [],
    ["it was answered too late while it was the next message to run"],
  ]);
});

test("a message joined to the running turn's prompt is given, and waits again once agy failed that turn", () => {
  const joinedAfterLoss = (whileJoined: readonly TraceEvent[], onceFailed: readonly TraceEvent[]): Trace => [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    { kind: "opened", launch: 1 },
    { kind: "prompt", launch: 1, prompt: 3, message: "user-1", joined: ["user-2"] },
    ...whileJoined,
    { kind: "prompt_end", prompt: 3, ending: "refused" },
    result("user-1", true),
    ...onceFailed,
    { kind: "prompt", launch: 1, prompt: 4, message: "user-2" },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect([
    subjectsOf(joinedAfterLoss(sendNow("too_late"), [])),
    subjectsOf(joinedAfterLoss([], sendNow("too_late"))),
  ]).toEqual([[], ["it was answered too late while it was the next message to run"]]);
});

test("a turn a second Send now finds over is judged on the first: it was not stopped, or it was", () => {
  const twice = (isStopped: boolean): Trace => [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    ...sendNow("applied"),
    ...[CANCEL].filter(() => isStopped),
    { kind: "prompt_end", prompt: 1, ending: "cancelled" },
    ...sendNow("applied", "user-2", waiting(["user-1"], "user-2")),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2", joined: ["user-1"] },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect([twice(false), twice(true)].map(subjectsOf)).toEqual([
    ["the work it was pressed in was not stopped"],
    [],
  ]);
});
