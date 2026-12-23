import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, endedWithNone, result } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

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

function sendNow(outcome: "applied" | "too_late", uuid = "user-2"): readonly TraceEvent[] {
  const request = wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", uuid],
    ["priority", "now"],
  ]);
  return [{ kind: "control", id: "d-1", request }, answer("d-1", { outcome })];
}

/** `agy` begins a turn of its own over ACP, with no Desktop turn open. */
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

test("an applied Send now whose turn ends unstopped is reported, unless the moved message's hooks still decide", () => {
  expect(subjectsOf(unstopped([], []))).toEqual(["the work it was pressed in was not stopped"]);
  expect(subjectsOf(unstopped([hooks(true)], [hooks(false)]))).toEqual([]);
});

test("a turn whose prompt agy refused at the door owes no stop: no work ran", () => {
  const refused = unstopped([], []).map((event): TraceEvent => {
    if (event.kind === "prompt_end" && event.prompt === 1) {
      return { ...event, ending: "refused" };
    }
    return event;
  });
  expect(subjectsOf(refused)).toEqual([]);
});

test("a turn that ran a steered message owes the stop, though agy refused its opener at the door", () => {
  const steered: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    { kind: "prompt_end", prompt: 1, ending: "refused" },
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-3" },
    LATER_2,
    ...sendNow("applied"),
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-1", true),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect(subjectsOf(steered)).toEqual(["the work it was pressed in was not stopped"]);
});

test("the stop is owed to the turn, even while agy is opened again to be given that turn's prompt", () => {
  const reopened: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    ...sendNow("applied"),
    { kind: "opened", launch: 1 },
    { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 1, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const cancelled: Trace = reopened.toSpliced(10, 0, { kind: "cancel", launch: 1 });
  expect([subjectsOf(reopened), subjectsOf(cancelled)]).toEqual([
    ["the work it was pressed in was not stopped"],
    [],
  ]);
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
  expect([next, behind, behindUnread].map(subjectsOf)).toEqual([
    ["it was answered too late while it was the next message to run"],
    [],
    [],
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

test("a message given again after agy refused it is followed: moved by Send now, it may be given next", () => {
  const regiven: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    ...sendNow("applied"),
    CANCEL,
    { kind: "prompt_end", prompt: 1, ending: "cancelled" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect(subjectsOf(regiven)).toEqual([]);
});

test("pressed with no turn open, a message on its way may go first only if its turn is stopped or took nothing, however that turn ends", () => {
  const first = (isStopped: boolean, ending: "done" | "refused"): Trace => [
    OPENED,
    USER_1,
    LATER_2,
    ...sendNow("applied"),
    PROMPT_1,
    ...[CANCEL].filter(() => isStopped),
    { kind: "prompt_end", prompt: 1, ending },
    result("user-1", ending === "refused"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const runs = [first(true, "done"), first(false, "done"), first(false, "refused")];
  const expected = [[], ["a waiting message went ahead of it"], []];
  expect(runs.map(subjectsOf)).toEqual(expected);
  expect(runs.map((run) => subjectsOf(endedWithNone(run, "user-1", "user-2")))).toEqual(expected);
});

test("a turn's opening message agy refused is taken while its turn gives it again; a refused steer waits again", () => {
  const givenInItsTurn: Trace = [
    OPENED,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "refused" },
    { kind: "exited", launch: 0 },
    { kind: "opened", launch: 1 },
    ...sendNow("too_late"),
    { kind: "prompt", launch: 1, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const refusedSteerNext: Trace = [
    OPENED,
    USER_1,
    PROMPT_1,
    LATER_2,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    ...sendNow("too_late"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  expect([subjectsOf(givenInItsTurn), subjectsOf(refusedSteerNext)]).toEqual([
    [],
    ["it was answered too late while it was the next message to run"],
  ]);
});

test("a joined opener does not stand for a stop, unless the lost launch is reopened for an unread give-back", () => {
  const live: Trace = [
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
  const lostGiveBack = (firstEnding: "cancelled" | "refused", isAtDoor?: true): Trace => [
    OPENED,
    USER_1,
    PROMPT_1,
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ending: firstEnding, ...(isAtDoor && { isAtDoor }) },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 3, ending: "ended" },
    { kind: "opened", launch: 1 },
    { kind: "user", uuid: "user-3" },
    ...sendNow("applied", "user-3"),
    { kind: "prompt", launch: 1, prompt: 4, message: "user-3", joined: ["user-2"] },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
    SETTLED,
  ];
  expect([
    subjectsOf(live),
    subjectsOf(lostGiveBack("cancelled")),
    subjectsOf(lostGiveBack("refused", true)),
  ]).toEqual([
    ["the work it was pressed in was not stopped"],
    [],
    ["the work it was pressed in was not stopped"],
  ]);
});
