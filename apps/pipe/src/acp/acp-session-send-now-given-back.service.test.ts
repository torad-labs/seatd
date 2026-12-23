import { expect, test } from "bun:test";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { SEND_NOW_ROWS } from "./acp-send-now.policy.ts";
import type { SendNowDecision, SendNowPair, SendNowRows } from "./acp-send-now.types.ts";

/*
 * The Send now checker once a turn has ended with no result: `agy` let go of its message unread once more, and the
 * message goes again with the next turn, joined behind the one that opens it or opening it itself. A Send now pressed
 * in that next turn owes it a stop, so a session that moves the message and stops nothing must be reported there.
 */

const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
/** The person's Stop, and `agy`'s answer to it. */
const STOPPED: readonly ModelOp[] = [{ kind: "interrupt" }, { kind: "finish", end: "cancelled" }];
/** `agy` exits before it reads the second message, which is given again as a turn of its own. */
const GIVEN_AGAIN: readonly ModelOp[] = [
  USER,
  { kind: "read", isCut: false },
  USER,
  { kind: "exit", isPromptFirst: false },
];
const PRESSED: readonly ModelOp[] = [LATER, SEND_NOW, END_TURN, END_TURN];

/** The table, but Send now on a message free to go next moves it and stops nothing. */
const STOPS_NOTHING: SendNowRows = SEND_NOW_ROWS.map(
  ([pair, decision]): readonly [SendNowPair, SendNowDecision] => {
    if (pair === "busy:free") {
      return [pair, "next"];
    }
    return [pair, decision];
  },
);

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
