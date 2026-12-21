import { describe, expect, test } from "bun:test";
import { answerLine, askLine, inModeScene, modesAfterSwitch, untilRead } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * A mode request counts by an answer that can be told to be its own. One sent without an id, or under an id the
 * program still owes an answer for, has no such answer: it counts as refused, so a bypass asked that way is never
 * the replacement's, and a move to plan asked that way still is. Answers that come out of order count in the order
 * the requests were asked. Each case reads the mode on the replacement's argv.
 */

const CONTEXT_ASK = '{"type":"control_request","request_id":"dup","request":{"subtype":"get_context_usage"}}';

function unnamedAsk(mode: string): string {
  return `{"type":"control_request","request":{"subtype":"set_permission_mode","mode":"${mode}"}}`;
}

interface Row {
  readonly name: string;
  readonly launched: string;
  /** What Desktop sends, in order. */
  readonly asked: readonly string[];
  /** What the program writes once it has read all of it, in order. */
  readonly answered: readonly string[];
  readonly seeded: string;
}

const ROWS: readonly Row[] = [
  {
    name: "a bypass asked without an id is not the replacement's",
    launched: "default",
    asked: [unnamedAsk("bypassPermissions")],
    answered: [],
    seeded: "default",
  },
  {
    name: "a move to plan asked without an id is still asked of the replacement",
    launched: "default",
    asked: [unnamedAsk("plan")],
    answered: [],
    seeded: "plan",
  },
  {
    name: "a bypass asked under the id of an open move to plan is not accepted by the answer to that move",
    launched: "default",
    asked: [askLine("dup", "plan"), askLine("dup", "bypassPermissions")],
    answered: [answerLine("dup", "success"), answerLine("dup", "error")],
    seeded: "plan",
  },
  {
    name: "a bypass asked under the id of another open request is not accepted by the answer to that request",
    launched: "default",
    asked: [CONTEXT_ASK, askLine("dup", "bypassPermissions")],
    answered: [answerLine("dup", "success"), answerLine("dup", "error")],
    seeded: "default",
  },
  {
    name: "a later request accepted first stands over an earlier one refused after it",
    launched: "acceptEdits",
    asked: [askLine("m1", "plan"), askLine("m2", "default")],
    answered: [answerLine("m2", "success"), answerLine("m1", "error")],
    seeded: "default",
  },
];

describe("the mode a replacement program is started in, when", () => {
  test.each(ROWS)("$name", async (row) => {
    const seeded = await inModeScene(row.launched, async ({ host, seen }) => {
      const [first] = host.started;
      host.send(`${row.asked.join("\n")}\n`);
      await untilRead(first, row.asked.at(-1) ?? "");
      for (const answer of row.answered) {
        first?.say(answer);
      }
      await until(
        () => row.answered.every((answer) => seen().includes(answer)),
        "Desktop was told each answer",
      );
      return await modesAfterSwitch(host);
    });
    expect(seeded).toEqual([row.seeded]);
  });
});
