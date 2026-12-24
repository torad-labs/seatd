import { expect, test } from "bun:test";
import {
  A_THOUGHT_AFTER_AN_OWN_REPLY_WITH_A_CARD_AT_REST,
  CARD_AT_REST_NEIGHBOURS,
} from "./_acp-session-quiet-card-cases.ts";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { type QuietFindings, runQuietModel } from "./_acp-session-quiet-model.ts";

/*
 * The quiet model (`acp-session-model-quiet.service.test.ts`) over a turn `agy` begins on its own while a card it
 * asked is open at rest (`_acp-session-quiet-card-cases.ts`): the card hides that turn's end behind `requires_action`,
 * and the model still sees the turn after it begin.
 */

/** What Desktop was last told before the run's end closed the session. */
function toldAtTheEnd(trace: QuietFindings["trace"]): string | undefined {
  return desktopViewOf(
    trace.slice(
      0,
      trace.findIndex((event) => event.kind === "ops_end"),
    ),
  ).told;
}

test("after a card at rest, the next self-turn stays running until its own reply", async () => {
  const orderings = [
    [
      "hosted CI's draw -828126570: a thought after agy's own reply, the card denied",
      A_THOUGHT_AFTER_AN_OWN_REPLY_WITH_A_CARD_AT_REST,
    ],
    ...CARD_AT_REST_NEIGHBOURS,
  ] as const;
  for (const [name, ops] of orderings) {
    const open = await runQuietModel(ops);
    expect(open.broken, name).toEqual([]);
    expect(toldAtTheEnd(open.trace), name).toBe("running");
    const ended = await runQuietModel([
      ...ops,
      { kind: "say", word: 0 },
      { kind: "reply" },
      { kind: "quiet" },
    ]);
    expect(ended.broken, name).toEqual([]);
    expect(toldAtTheEnd(ended.trace), name).toBe("idle");
  }
});
