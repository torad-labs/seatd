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

test.each([
  [
    "hosted CI's draw -828126570: a thought after agy's own reply, the card denied",
    A_THOUGHT_AFTER_AN_OWN_REPLY_WITH_A_CARD_AT_REST,
  ],
  ...CARD_AT_REST_NEIGHBOURS,
])(
  "with a card open at rest, agy's own reply ends its turn, and %s: the turn of agy's own after it is the one nothing ends on its own, running until agy's next reply",
  async (_name, ops) => {
    const open = await runQuietModel(ops);
    expect(open.broken).toEqual([]);
    expect(toldAtTheEnd(open.trace)).toBe("running");
    const ended = await runQuietModel([
      ...ops,
      { kind: "say", word: 0 },
      { kind: "reply" },
      { kind: "quiet" },
    ]);
    expect(ended.broken).toEqual([]);
    expect(toldAtTheEnd(ended.trace)).toBe("idle");
  },
);
