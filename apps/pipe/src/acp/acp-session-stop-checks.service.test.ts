import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, echo, frame, result, stop, stoppedResult } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The session model's checker on what a Stop owes the messages sent before it (`_acp-session-stop-checks.ts`), on
 * hand-built traces: each invariant's breaking trace is in `acp-session-model-checks.service.test.ts`; these show what
 * breaks none, and that a stopped answer is one result.
 */

const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };

function brokenBy(trace: Trace): readonly string[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

test("a message a Stop reached while agy was idle, answered once as stopped, and one sent after the Stop that runs", () => {
  expect(
    brokenBy([
      USER_1,
      ...stop("d-2"),
      USER_2,
      stoppedResult("user-1"),
      { kind: "prompt", launch: 0, prompt: 1, message: "user-2" },
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-2"),
      SETTLED,
    ]),
  ).toEqual([]);
});

test("a stopped message answered twice breaks the one-result rule", () => {
  expect(
    brokenBy([USER_1, ...stop("d-2"), stoppedResult("user-1"), stoppedResult("user-1"), SETTLED]),
  ).toEqual(["each Desktop turn ends with one result, naming the message that opened it"]);
});

/** `agy` begins a turn of its own with a message to Desktop, outside any Desktop turn. */
const OWN_TURN: TraceEvent = { kind: "update", launch: 0, update: "agent_message_chunk" };
const OPENED: TraceEvent = { kind: "opened", launch: 0 };

/** `stopped` with the Stop's message answered as stopped, and `ran` with it given to `agy` and answered. */
function bothWays(before: readonly TraceEvent[]): readonly (readonly string[])[] {
  const stopped: Trace = [...before, stoppedResult("user-1"), SETTLED];
  const ran: Trace = [
    ...before,
    { kind: "prompt", launch: 0, prompt: 9, message: "user-1" },
    { kind: "prompt_end", prompt: 9, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  return [stopped, ran].map(brokenBy);
}

test("with agy open and idle, a Stop owes the message it reached a stopped answer, and giving it to agy breaks the rule", () => {
  expect(bothWays([OPENED, USER_1, ...stop("d-2")])).toEqual([
    [],
    ["a message a Stop reached before agy was given it never reaches agy"],
  ]);
});

test("a Stop while a turn agy began itself may be open allows the stopped answer and owes none", () => {
  expect(bothWays([OPENED, OWN_TURN, USER_1, ...stop("d-2")])).toEqual([[], []]);
});

test("a turn agy began itself ends at its result naming no message; a Stop after it owes the stopped answer", () => {
  const [, ran] = bothWays([OPENED, OWN_TURN, result(null), USER_1, ...stop("d-2")]);
  expect(ran).toEqual(["a message a Stop reached before agy was given it never reaches agy"]);
});

test("a Stop while agy has not answered a prompt whose turn ended allows the stopped answer and owes none", () => {
  const held: readonly TraceEvent[] = [
    OPENED,
    { kind: "user", uuid: "user-0" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-0" },
    result("user-0"),
    USER_1,
    ...stop("d-2"),
    { kind: "prompt_end", prompt: 1, ending: "cancelled" },
  ];
  expect(bothWays(held).map((broken) => broken.filter((rule) => rule.includes("Stop")))).toEqual([[], []]);
});

/** Desktop is shown the session in `state`, as the translator says it (`session_state_changed`). */
function shown(state: string): TraceEvent {
  return frame({ type: "system", subtype: "session_state_changed", state });
}

test("a Stop while Desktop is shown the session running is that turn's and owes none; once shown idle, it owes", () => {
  const whileRunning = bothWays([OPENED, USER_1, shown("running"), ...stop("d-2"), shown("idle")]);
  const onceIdle = bothWays([OPENED, USER_1, shown("running"), shown("idle"), ...stop("d-2")]);
  expect([whileRunning, onceIdle]).toEqual([
    [[], []],
    [[], ["a message a Stop reached before agy was given it never reaches agy"]],
  ]);
});

const TURN_STOP =
  "a Stop during a turn ends it: its message is not given to agy again, and its result says stopped if agy was lost";

const LOST_AS_SUCCESS =
  "a message agy refused or lost is given to it again, or its turn's result is an error";

/** A turn whose `agy` was lost holding its prompt, then Stopped, then ended with `end`. */
function lostThenStopped(end: TraceEvent): Trace {
  return [
    USER_1,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    ...stop("d-2"),
    end,
    SETTLED,
  ];
}

test("a turn a Stop ended after agy was lost holding it says stopped; an error or a success that is not stopped breaks", () => {
  expect(
    [stoppedResult("user-1"), result("user-1", true), result("user-1")].map(lostThenStopped).map(brokenBy),
  ).toEqual([[], [TURN_STOP], [TURN_STOP, LOST_AS_SUCCESS]]);
});

/**
 * A turn with a steered message, stopped while `agy`, lost after the Stop, held its prompt; `read` (and shown) or not.
 * `agy` reads the turn's message before the steer is given, so its reads are watched, unless `isWatched` is false.
 */
function steeredThenLost(read: readonly TraceEvent[], isWatched = true): TraceEvent[] {
  const watched: TraceEvent[] = [];
  if (isWatched) {
    watched.push({ kind: "read", launch: 0, prompt: 1, isCut: false });
  }
  return [
    USER_1,
    USER_2,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ...watched,
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    ...read,
    ...stop("d-3"),
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    stoppedResult("user-1"),
  ];
}

// A stopped result is Claude Code's interrupted error (#90), so it tells Desktop of a steered message agy had not read.
test("a stopped result tells Desktop of a steered message agy was lost holding, read or not, or one given again", () => {
  const read = [
    ...steeredThenLost([{ kind: "read", launch: 0, prompt: 2, isCut: false }, echo("user-2")]),
    SETTLED,
  ];
  const givenAgain: Trace = [
    ...steeredThenLost([]),
    { kind: "prompt", launch: 1, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
  const leftUnread = [...steeredThenLost([]), SETTLED];
  const unwatched = [...steeredThenLost([echo("user-2")], false), SETTLED];
  expect([read, givenAgain, leftUnread, unwatched].map(brokenBy)).toEqual([[], [], [], []]);
});

test("a turn a Stop reached while agy still held its prompt ends as agy answered it", () => {
  const trace: Trace = [
    USER_1,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ...stop("d-2"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect(brokenBy(trace)).toEqual([]);
});

test("a steer agy refused in a turn a Stop ended, before the Stop or after it, is owed one stopped answer of its own", () => {
  const steeredThenStopped = (isRefusedAfterStop: boolean): Trace => {
    const refused: TraceEvent = { kind: "prompt_end", prompt: 2, ending: "refused" };
    const stopping = stop("d-3");
    let middle: readonly TraceEvent[] = [refused, ...stopping];
    if (isRefusedAfterStop) {
      middle = [...stopping, refused];
    }
    return [
      USER_1,
      USER_2,
      { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
      { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
      ...middle,
      { kind: "prompt_end", prompt: 1, ending: "done" },
      result("user-1"),
    ];
  };
  const answered = [false, true].map((isAfter) =>
    brokenBy([...steeredThenStopped(isAfter), stoppedResult("user-2"), SETTLED]),
  );
  const unanswered = brokenBy([...steeredThenStopped(false), SETTLED]);
  expect(answered).toEqual([[], []]);
  expect(unanswered).toEqual([
    LOST_AS_SUCCESS,
    "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again",
  ]);
});

test("a turn a Stop ended, its last prompt a steer agy refused, says stopped when agy was lost holding its first", () => {
  const refusedThenLost = (end: TraceEvent): Trace => [
    USER_1,
    USER_2,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    ...stop("d-3"),
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    end,
    stoppedResult("user-2"),
    SETTLED,
  ];
  expect(
    [stoppedResult("user-1"), result("user-1", true), result("user-1")].map(refusedThenLost).map(brokenBy),
  ).toEqual([[], [TURN_STOP], [TURN_STOP, LOST_AS_SUCCESS]]);
});

/** The wire key naming `user-2`, for a withdrawal of it and its answer. */
const UUID_2: readonly [string, string] = ["message_uuid", "user-2"];

test("a steer agy refused in a turn a Stop ended, withdrawn and told so, owes no stopped answer; one not told still does", () => {
  const withdrawnThenStopped = (isTold: boolean): Trace => [
    USER_1,
    USER_2,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "refused" },
    { kind: "control", id: "d-3", request: wireObject([["subtype", "cancel_async_message"], UUID_2]) },
    answer("d-3", wireObject([["cancelled", isTold], UUID_2])),
    ...stop("d-4"),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    SETTLED,
  ];
  expect([true, false].map(withdrawnThenStopped).map(brokenBy)).toEqual([
    [],
    [
      LOST_AS_SUCCESS,
      "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again",
    ],
  ]);
});
