import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, result } from "./_acp-model-trace-lines.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The Send now checker on a turn whose `agy` is lost as Send now is pressed. A turn whose message was given before in
 * another turn may be over then, with no result and nothing to show it, so it owes the stop only if it runs again. Any
 * other ends with a result, which says whether it was stopped.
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
  const untaken: TraceEvent = { ...pressed, atPress: { ...pressed.atPress, taken: undefined } };
  expect(subjectsOf(trace.with(press, untaken))).toEqual([]);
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

/**
 * `user-2`, steered into `user-1`'s turn, is given again as a turn of its own, whose `agy` exits. Send now on `user-3`
 * is `applied` then. `steered` is how `user-2`'s first prompt ended, and `after` what follows the press.
 */
function lostTurn(
  steered: Pick<Extract<TraceEvent, { readonly kind: "prompt_end" }>, "ending" | "isAtDoor">,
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
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 3, ending: "ended" },
    { kind: "user", uuid: "user-3" },
    ...sentNow("user-3"),
    { kind: "opened", launch: 1 },
    ...after,
    { kind: "settled", failure: undefined },
  ];
}

/** The turn was over: its message goes again behind the one Send now moved. */
const JOINED_NEXT: readonly TraceEvent[] = [
  { kind: "prompt", launch: 1, prompt: 4, message: "user-3", joined: ["user-2"] },
  { kind: "prompt_end", prompt: 4, ending: "done" },
  result("user-3"),
];
/** The turn went on: the `agy` opened for it is given its message again, and nothing stops it. */
const RUN_AGAIN: readonly TraceEvent[] = [
  { kind: "prompt", launch: 1, prompt: 4, message: "user-2" },
  { kind: "prompt_end", prompt: 4, ending: "done" },
  result("user-2"),
  { kind: "prompt", launch: 1, prompt: 5, message: "user-3" },
  { kind: "prompt_end", prompt: 5, ending: "done" },
  result("user-3"),
];

test("a lost turn whose message agy had let go of before owes the stop only if it runs again", () => {
  const letGo = { ending: "cancelled" } as const;
  expect(subjectsOf(lostTurn(letGo, JOINED_NEXT))).toEqual([]);
  expect(subjectsOf(lostTurn(letGo, RUN_AGAIN))).toEqual([NOT_STOPPED]);
});

test("a lost turn owes the stop though it runs no more, when its message was only turned away at the door before", () => {
  expect(subjectsOf(lostTurn({ ending: "refused", isAtDoor: true }, JOINED_NEXT))).toEqual([NOT_STOPPED]);
});

test("a lost turn owes the stop though it runs no more, when its message was given before in that turn alone", () => {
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
    result("user-1", true),
    { kind: "opened", launch: 2 },
    { kind: "prompt", launch: 2, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
  expect(subjectsOf(lostTwice)).toEqual([NOT_STOPPED]);
});
