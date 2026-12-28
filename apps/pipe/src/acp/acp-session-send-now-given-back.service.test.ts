import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { SEND_NOW_ROWS } from "./acp-send-now.policy.ts";
import type { SendNowDecision, SendNowPair, SendNowRows } from "./acp-send-now.types.ts";

/*
 * The Send now checker once a turn has ended with no result: `agy` let go of its message unread once more, and the
 * message goes again with the next turn, joined behind the one that opens it or opening it itself. A Send now pressed
 * in that next turn owes it a stop, so a session that moves the message and stops nothing must be reported there. The
 * message given again waits as any other does, and may not run before the one Send now moved.
 */

const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const CANCELLED: ModelOp = { kind: "finish", end: "cancelled" };
/** The person's Stop, and `agy`'s answer to it. */
const STOPPED: readonly ModelOp[] = [{ kind: "interrupt" }, CANCELLED];
/** `agy` exits before it reads the second message, which is given again as a turn of its own. */
const GIVEN_AGAIN: readonly ModelOp[] = [USER, { kind: "read", isCut: false }, USER, { kind: "exit" }];
const PRESSED: readonly ModelOp[] = [LATER, SEND_NOW, END_TURN, END_TURN];

/** The turn, another message steered into it, ends with no result as `agy` exits, and a request opens the next `agy`. */
const OVER_AS_REQUEST_OPENS: readonly ModelOp[] = [
  USER,
  { kind: "initialize" },
  { kind: "slow_open", isSlow: true },
  { kind: "exit" },
];

/** The table with `pair` decided as `decision`. */
function rowsWith(pair: SendNowPair, decision: SendNowDecision): SendNowRows {
  return SEND_NOW_ROWS.map((row): readonly [SendNowPair, SendNowDecision] => {
    if (row[0] === pair) {
      return [pair, decision];
    }
    return row;
  });
}

/** Send now on a message free to go next moves it and stops nothing. */
const STOPS_NOTHING = rowsWith("busy:free", "next");
/** Send now on a message free to go next is too late while no turn runs. */
const TOO_LATE_BETWEEN_TURNS = rowsWith("idle:free", "too-late");

test.each([
  ["joined behind the message that opens it", [...GIVEN_AGAIN, LATER, SEND_NOW, ...STOPPED, ...PRESSED]],
  ["as the message that opens it", [...GIVEN_AGAIN, ...STOPPED, ...PRESSED]],
] as const)(
  "a Send now that stops nothing is reported in a turn that gives a let-go message again, %s",
  async (_place, ops) => {
    expect(unexcused(await runModel(ops, undefined, STOPS_NOTHING))).toEqual([
      expect.stringContaining("the work it was pressed in was not stopped"),
    ]);
    expect(unexcused(await runModel(ops))).toEqual([]);
  },
);

test("too_late on the message free to go next is reported between a turn over with no result and the next one", async () => {
  const ops = [...GIVEN_AGAIN, ...OVER_AS_REQUEST_OPENS, LATER, SEND_NOW];
  expect(unexcused(await runModel(ops, undefined, TOO_LATE_BETWEEN_TURNS))).toEqual([
    expect.stringContaining("it was answered too late while it was the next message to run"),
  ]);
  expect(unexcused(await runModel(ops))).toEqual([]);
});

test("a let-go message given again before the one Send now moved is reported, though agy was given it before", async () => {
  const { trace } = await runModel([...GIVEN_AGAIN, LATER, SEND_NOW, CANCELLED]);
  const subjectsOf = (run: Trace): readonly string[] => sendNowViolations(run).map(({ subject }) => subject);
  const next = trace.findLastIndex((event) => event.kind === "prompt");
  expect(trace[next]).toMatchObject({ message: "user-3", joined: ["user-2"] });
  expect(subjectsOf(trace)).toEqual([]);

  const prompt = trace.length;
  const ahead: Trace = [
    { kind: "prompt", launch: 1, prompt, message: "user-2" },
    { kind: "prompt_end", prompt, ending: "done" },
    result("user-2"),
  ];
  expect(subjectsOf(trace.toSpliced(next, 0, ...ahead))).toEqual(["a waiting message went ahead of it"]);
  // A returned steer needs an ordinary message waiting before the mode change.
  const { trace: returned } = await runModel([
    USER,
    { kind: "read", isCut: false },
    USER,
    LATER,
    { kind: "control", subtype: "set_permission_mode" },
    USER,
    SEND_NOW,
    CANCELLED,
  ]);
  expect(sendNowViolations(returned)).toEqual([]);
  const altered: Trace = returned.map((event) => {
    if (event.kind !== "control" || event.atPress === undefined) {
      return event;
    }
    return { ...event, atPress: { ...event.atPress, promoted: ["user-3"] } };
  });
  expect(sendNowViolations(altered).map(({ subject }) => subject)).toContain(
    "a waiting message went ahead of it",
  );
});

test("a previous echo does not consume a cancelled retry that never reached the agent", async () => {
  // Seed 1623149517. The first turn echoes the steer, then fails. Its retry waits under the old mode.
  const { trace } = await runModel([
    USER,
    USER,
    LATER,
    LATER,
    SEND_NOW,
    { kind: "mode", mode: "default" },
    { kind: "finish", end: "failed" },
    USER,
    SEND_NOW,
    CANCELLED,
  ]);
  const retry = 4;
  expect(trace).toContainEqual({ kind: "prompt_end", prompt: retry, ending: "cancelled", isUngiven: true });
  expect(sendNowViolations(trace)).toEqual([]);

  const consumed: Trace = trace.map((event) => {
    if (event.kind === "prompt_end" && event.prompt === retry) {
      return { ...event, isUngiven: false };
    }
    return event;
  });
  expect(sendNowViolations(consumed).map(({ subject }) => subject)).toEqual([
    "a waiting message went ahead of it",
  ]);
});
