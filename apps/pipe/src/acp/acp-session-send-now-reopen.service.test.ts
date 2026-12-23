import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, result } from "./_acp-model-trace-lines.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The Send now checker on a turn whose `agy` is lost as Send now is pressed, and is being opened again. A turn whose
 * message was given before in another turn, unread, ends with no result when it is stopped then, so nothing shows the
 * stop but that the turn goes no further. Any other ends with a result, which says whether it was stopped.
 */

const NOT_STOPPED = "the work it was pressed in was not stopped";

function subjectsOf(trace: Trace): readonly string[] {
  return sendNowViolations(trace).map(({ subject }) => subject);
}

test("Send now owes no stop to an unread retry lost through its final steer, whether or not the next message is taken", async () => {
  const run = await runModel(
    [
      { kind: "user", priority: "later" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "user", priority: "later" },
      { kind: "exit", isPromptFirst: false },
      { kind: "send_now", pick: 0 },
    ],
    { ...DEFAULT_FLAGS, effort: "low", isLostCopyRead: false, agentVariant: "steer_done" },
  );
  const { trace } = run;
  expect(trace.findLast((event) => event.kind === "prompt")).toMatchObject({
    message: "user-4",
    joined: ["user-2", "user-3"],
  });
  expect(unexcused(run)).toEqual([]);

  const press = trace.findLastIndex((event) => event.kind === "control");
  const pressed = trace[press];
  if (pressed?.kind !== "control" || pressed.atPress?.taken !== "user-2") {
    throw new Error("Send now was not pressed with user-2 taken");
  }
  const { queue } = pressed.atPress;
  const untaken: TraceEvent = {
    ...pressed,
    atPress: { ...pressed.atPress, queue: ["user-2", ...queue], taken: undefined },
  };
  expect(subjectsOf(trace.with(press, untaken))).toEqual([]);
});

test("a stop that leaves no sign is owed no more once a second Send now finds the turn over", async () => {
  const run = await runModel([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "exit", isPromptFirst: false },
    { kind: "slow_open", isSlow: true },
    { kind: "exit", isPromptFirst: false },
    { kind: "user", priority: "later" },
    { kind: "send_now", pick: 0 },
    { kind: "exit", isPromptFirst: false },
    { kind: "send_now", pick: 0 },
  ]);
  expect(run.trace.filter((event) => event.kind === "control")).toMatchObject([
    { atPress: { queue: ["user-3"], taken: undefined } },
    { atPress: { queue: ["user-2"], taken: "user-3" } },
  ]);
  expect(unexcused(run)).toEqual([]);
});

/** Send now on `uuid`, answered `applied`. */
function sentNow(uuid: string): readonly TraceEvent[] {
  const request = wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", uuid],
    ["priority", "now"],
  ]);
  return [{ kind: "control", id: "d-1", request }, answer("d-1", { outcome: "applied" })];
}

/** `agy` let go of a prompt it had taken. */
const LET_GO = { ending: "cancelled" } as const;
/** The `agy` running `user-2`'s turn exits. */
const LOST: readonly TraceEvent[] = [
  { kind: "exited", launch: 0 },
  { kind: "prompt_end", prompt: 3, ending: "ended" },
];

/**
 * `user-2`, steered into `user-1`'s turn, is given again as a turn of its own. `steered` is how its first prompt ended,
 * `before` what comes before Send now on `user-3`, which is `applied`, and `after` what follows.
 */
function pressedInTurn(
  steered: Pick<Extract<TraceEvent, { readonly kind: "prompt_end" }>, "ending" | "isAtDoor">,
  before: readonly TraceEvent[],
  after: readonly TraceEvent[],
): Trace {
  return [
    { kind: "opened", launch: 0 },
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "done" },
    { kind: "prompt_end", prompt: 2, ...steered },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    ...before,
    { kind: "user", uuid: "user-3" },
    ...sentNow("user-3"),
    ...after,
    { kind: "settled", failure: undefined },
  ];
}

/** The turn went no further: its message goes again behind the one Send now moved. */
const JOINED_NEXT: readonly TraceEvent[] = [
  { kind: "opened", launch: 1 },
  { kind: "prompt", launch: 1, prompt: 4, message: "user-3", joined: ["user-2"] },
  { kind: "prompt_end", prompt: 4, ending: "done" },
  result("user-3"),
];
/** The turn went on unstopped: the `agy` opened for it was given its message again, and was lost too. */
const RUN_AGAIN: readonly TraceEvent[] = [
  { kind: "opened", launch: 1 },
  { kind: "prompt", launch: 1, prompt: 4, message: "user-2" },
  { kind: "exited", launch: 1 },
  { kind: "prompt_end", prompt: 4, ending: "ended" },
  { kind: "opened", launch: 2 },
  { kind: "prompt", launch: 2, prompt: 5, message: "user-3", joined: ["user-2"] },
  { kind: "prompt_end", prompt: 5, ending: "done" },
  result("user-3"),
];
/** The turn's message was answered, as one that could not run, before the one Send now moved had its turn. */
const ANSWERED_FIRST: readonly TraceEvent[] = [
  result("user-2", true),
  { kind: "opened", launch: 1 },
  { kind: "prompt", launch: 1, prompt: 4, message: "user-3" },
  { kind: "prompt_end", prompt: 4, ending: "done" },
  result("user-3"),
];

test("a lost turn whose message agy had let go of before is reported as not stopped only if it goes on", () => {
  const runs = [JOINED_NEXT, RUN_AGAIN, ANSWERED_FIRST].map((after) =>
    subjectsOf(pressedInTurn(LET_GO, LOST, after)),
  );
  expect(runs).toEqual([[], [NOT_STOPPED], [NOT_STOPPED]]);
});

test("a turn agy still ran as Send now was pressed owes the stop, though it then ends with no result by itself", () => {
  const ownEnd: Trace = [
    { kind: "prompt_end", prompt: 3, ...LET_GO },
    { kind: "prompt", launch: 0, prompt: 4, message: "user-3", joined: ["user-2"] },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
  ];
  expect(subjectsOf(pressedInTurn(LET_GO, [], ownEnd))).toEqual([NOT_STOPPED]);
});

test("a lost turn owes the stop though it goes no further, when its message was only turned away at the door before", () => {
  const turnedAway = { ending: "refused", isAtDoor: true } as const;
  expect(subjectsOf(pressedInTurn(turnedAway, LOST, JOINED_NEXT))).toEqual([NOT_STOPPED]);
});

test("a lost turn owes the stop though it goes no further, when its message was given before in that turn alone", () => {
  const lostTwice: Trace = [
    { kind: "opened", launch: 0 },
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 1, ending: "ended" },
    { kind: "opened", launch: 1 },
    { kind: "prompt", launch: 1, prompt: 2, message: "user-1" },
    { kind: "user", uuid: "user-2", priority: "later" },
    { kind: "exited", launch: 1 },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    ...sentNow("user-2"),
    { kind: "opened", launch: 2 },
    { kind: "prompt", launch: 2, prompt: 3, message: "user-2", joined: ["user-1"] },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
  expect(subjectsOf(lostTwice)).toEqual([NOT_STOPPED]);
});
