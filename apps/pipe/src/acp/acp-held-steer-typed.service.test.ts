import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * A message typed while a question of `agy`'s is open, with a steer already in the turn. The typed message closes the
 * question's card, and closing the last card wakes what waited for it (`closeCard`): the typed message joins the
 * running turn at once, as one typed in place of an answer is meant to. The turn's one result settles all three.
 */

const USER: ModelOp = { kind: "user" };
const UNREAD_ASK: ModelOp = {
  kind: "ask",
  ask: "leave",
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

test("a message typed over a card joins the running turn at once, after the steer before it", async () => {
  const found = await runModel([USER, UNREAD_ASK, USER, { kind: "deliver" }, USER, END_TURN], {
    model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL,
    effort: "low",
  });

  expect(unexcused(found)).toEqual([]);
  expect(seenIn(found.trace)).toEqual({ given: [0, 1, 2], results: [0] });
});
