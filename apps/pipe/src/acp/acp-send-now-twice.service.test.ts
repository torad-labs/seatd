import { expect, test } from "bun:test";
import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { answeredIdOf, type Trace } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Send now pressed more than once in one turn while the runner has taken a message for `agy` that waits for it: for
 * a mode change `agy` has not answered, or for a new `agy` to open. A Send now on a waiting message moves it ahead and
 * owes the taken message's turn a stop (`stopsFor`). A later Send now on that taken message cannot also take effect:
 * the earlier promise is kept, so it is answered `too_late`. A later Send now on another waiting message is applied,
 * and a stop owed to a turn that has ended holds no taken message back. Each runs the real session with only its
 * edges faked, as the session model does, and every invariant but those a named exception excuses holds.
 */

const FLAGS: LaunchFlags = { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: undefined };
const USER: ModelOp = { kind: "user" };
/** `agy` holds its opens and changes of settings until delivered. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const MODE: ModelOp = { kind: "mode", mode: "default" };
/** Send now on the message sent `back` before the latest one. */
function sendNow(back: number): Extract<ModelOp, { readonly kind: "send_now" }> {
  return { kind: "send_now", pick: back };
}
/** A turn ends, a mode change `agy` does not answer yet, and the runner takes the next message, user-3, which waits. */
const TAKEN_BEHIND_MODE: readonly ModelOp[] = [USER, SLOW_OPEN, END_TURN, MODE, USER];

/** Each Send now's message and its answer's outcome, in the order Desktop pressed them. */
function sendNowAnswersOf(trace: Trace): readonly string[] {
  const asked = new Map<string, string>();
  const answers: string[] = [];
  for (const event of trace) {
    if (event.kind === "control" && stringField(event.request, "subtype") === "update_queued_message") {
      asked.set(event.id, stringField(event.request, "message_uuid") ?? "");
    } else if (event.kind === "frame") {
      const uuid = asked.get(answeredIdOf(event.line) ?? "");
      const outcome = stringField(recordField(recordField(event.line, "response"), "response"), "outcome");
      if (uuid !== undefined) {
        answers.push(`${uuid}: ${outcome}`);
      }
    }
  }
  return answers;
}

/** The messages in the order `agy` was first given them. */
function givenOrderOf(trace: Trace): readonly string[] {
  const given: string[] = [];
  for (const event of trace) {
    if (event.kind === "prompt" && event.message !== undefined && !given.includes(event.message)) {
      given.push(event.message);
    }
  }
  return given;
}

test("Send now twice in one turn, the second on the message on its way to agy: the first is applied and its message goes first, the second is too late", async () => {
  const found = await runModel([...TAKEN_BEHIND_MODE, USER, sendNow(0), sendNow(1)], FLAGS);
  expect(sendNowAnswersOf(found.trace)).toEqual(["user-4: applied", "user-3: too_late"]);
  expect(givenOrderOf(found.trace)).toEqual(["user-1", "user-4", "user-3"]);
  expect(unexcused(found)).toEqual([]);
});

test("Send now twice in one turn on two waiting messages, while another is on its way to agy: both are applied, and the later goes first", async () => {
  const found = await runModel([...TAKEN_BEHIND_MODE, USER, USER, sendNow(1), sendNow(0)], FLAGS);
  expect(sendNowAnswersOf(found.trace)).toEqual(["user-4: applied", "user-5: applied"]);
  expect(givenOrderOf(found.trace)).toEqual(["user-1", "user-5", "user-4", "user-3"]);
  expect(unexcused(found)).toEqual([]);
});

test("Send now on the message on its way to agy is applied when the message sent now that waits owes its stop to a turn already over", async () => {
  // Two Send nows while user-1 waits for `agy` to open: user-1's turn starts and is stopped for user-4, and user-3
  // still owes that ended turn a stop. `agy` is lost, the runner takes user-4 for a new one, and Send now on user-4.
  const ops: ModelOp[] = [
    SLOW_OPEN,
    USER,
    MODE,
    USER,
    USER,
    sendNow(1),
    sendNow(0),
    { kind: "deliver" },
    { kind: "exit", isPromptFirst: true },
    sendNow(0),
  ];
  const found = await runModel(ops, FLAGS);
  expect(sendNowAnswersOf(found.trace)).toEqual(["user-3: applied", "user-4: applied", "user-4: applied"]);
  expect(givenOrderOf(found.trace)).toEqual(["user-1", "user-4", "user-3"]);
  expect(unexcused(found)).toEqual([]);
});
