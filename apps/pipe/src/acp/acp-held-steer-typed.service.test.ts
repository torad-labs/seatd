import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * A message typed while `agy` holds a question it has not read and a steer it refused for that reason. The typed
 * message closes the question's card, and closing the last card wakes what waited for it (`closeCard`): the refused
 * steer, tried again once the question is closed, joins the running turn at once, and the typed message after it, as
 * a message typed in place of an answer is meant to. The turn's one result settles all three. Before every card closed
 * through one place, typing over a card woke nothing: both waited for the turn's end and opened the next turn.
 */

const USER: ModelOp = { kind: "user" };
const UNREAD_ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: true,
};
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };

interface Seen {
  /** Each message `agy` was given, in order, as indexes into those Desktop sent. */
  readonly given: readonly number[];
  /** The messages each result named, in order, as indexes into those Desktop sent. */
  readonly results: readonly number[];
}

function seenIn(trace: Trace): Seen {
  const sent: string[] = [];
  const given: number[] = [];
  const results: number[] = [];
  for (const event of trace) {
    if (event.kind === "user") {
      sent.push(event.uuid);
    } else if (event.kind === "prompt" && event.message !== undefined) {
      given.push(sent.indexOf(event.message));
    } else if (event.kind === "frame") {
      const result = resultOf(event.line);
      if (result !== undefined) {
        results.push(sent.indexOf(result.uuid ?? ""));
      }
    }
  }
  return { given, results };
}

test("a message typed over the card that refused a steer joins the running turn at once, after that steer", async () => {
  const found = await runModel([USER, UNREAD_ASK, USER, { kind: "deliver" }, USER, END_TURN, END_TURN], {
    model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL,
    effort: "low",
  });

  expect(unexcused(found)).toEqual([]);
  expect(seenIn(found.trace)).toEqual({ given: [0, 1, 1, 2], results: [0] });
});
