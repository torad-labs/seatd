import { expect, test } from "bun:test";
import { type Orderings, propertyTimeoutOf } from "./_acp-model-runs.ts";
import { AN_EXIT_WITH_A_CARD_OPEN } from "./_acp-session-quiet-cases.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { checkQuietModel, quietOrderingsOf, quietSeedOf } from "./_acp-session-quiet-property.ts";

/*
 * Unwatched-transcript half of the quiet session model (`acp-session-model-quiet.service.test.ts`): once `agy` holds
 * no prompt and no card is open, nothing ACP alone says leaves Desktop told `running`.
 */

const SEED: number = quietSeedOf(Bun.env.ACP_QUIET_SEED);
const ORDERINGS: Orderings = quietOrderingsOf(Bun.env.ACP_QUIET_RUNS);
const THIS_FILE = "apps/pipe/src/acp/acp-session-model-quiet-unwatched.service.test.ts";

test("agy exits with a card open at rest, with no transcript watched: every invariant holds", async () => {
  const found = await runQuietModel(AN_EXIT_WITH_A_CARD_OPEN, false);
  expect(found.broken).toEqual([]);
});

test.each([
  ["a thought", [{ kind: "update", update: "agent_thought_chunk" }, { kind: "quiet" }]],
  [
    "a call and its answer",
    [
      { kind: "update", update: "tool_call" },
      { kind: "update", update: "tool_call_update" },
      { kind: "quiet" },
    ],
  ],
  [
    "text after the person's turn ended, and a card answered",
    [
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "ask", method: "session/request_permission", isIdReused: false },
      { kind: "answer", pick: 0, isAllowed: true },
      { kind: "quiet" },
    ],
  ],
] satisfies [string, QuietOp[]][])(
  "with no transcript watched, %s from agy holding no prompt leaves Desktop idle",
  async (_name, ops) => {
    const found = await runQuietModel(ops, false);
    expect(found.broken).toEqual([]);
    expect(found.checked).toBeGreaterThan(0);
  },
);

test(
  `over any session with no transcript watched, Desktop's state, text and answers hold, and Desktop is idle once agy holds no prompt and no card is open (ACP_QUIET_SEED=${SEED}, ${ORDERINGS.runs} orderings)`,
  async () => {
    const ran = await checkQuietModel({
      hasTranscript: false,
      orderings: ORDERINGS,
      seed: SEED,
      file: THIS_FILE,
    });
    expect(ran).toBeGreaterThanOrEqual(ORDERINGS.runs);
  },
  propertyTimeoutOf(ORDERINGS),
);
