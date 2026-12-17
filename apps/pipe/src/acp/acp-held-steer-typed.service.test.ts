import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * A message typed while `agy` holds a question it has not read and a steer it refused for that reason. Today, as on
 * main, the typed message closes the question's card and joins neither turn: the refused steer waits for a step of
 * its turn to end, which the model's `agy` never signals, so it opens the next turn and the typed message joins it.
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

test("a message typed while a refused steer is held waits with it, and both run in the next turn", async () => {
  const found = await runModel([USER, UNREAD_ASK, USER, { kind: "deliver" }, USER, END_TURN, END_TURN], {
    model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL,
    effort: "low",
  });

  expect(unexcused(found)).toEqual([]);
  expect(seenIn(found.trace)).toEqual({ given: [0, 1, 1, 2], results: [0, 1] });
});
