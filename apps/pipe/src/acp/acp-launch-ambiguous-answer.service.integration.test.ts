import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { FIRST_STEP, LAST_STEP, LATER_STEP, type ModelOp } from "./_acp-ownership-model-ops.ts";
import { playedOver } from "./_acp-ownership-played.ts";
import { backgrounded, opened, turnEnded, witnessed } from "./_acp-ownership-sequences.ts";

afterAll(endOwned);

const PROMPT: ModelOp = { kind: "prompt" };
const TEST_MS = 30_000;
const BOTH_USES_AND_OTHER = 3;

test(
  "a launch first witnessed after agy ended its turn cannot answer the next use of the same call id",
  async () => {
    const played = await playedOver(
      [
        turnEnded("itself"),
        witnessed("b", FIRST_STEP),
        PROMPT,
        witnessed("b", LATER_STEP),
        { kind: "answerPrior", call: "b", step: FIRST_STEP },
      ],
      { host: process },
    );
    expect(played.running).toBe(2);
    expect(played.violations).toEqual([]);
  },
  TEST_MS,
);

test(
  "a late answer naming another call's shared step cannot complete the new use of the answering id",
  async () => {
    const played = await playedOver(
      [
        opened("other"),
        witnessed("other", LAST_STEP),
        backgrounded("other", LAST_STEP),
        witnessed("b", LAST_STEP),
        turnEnded("cancel"),
        PROMPT,
        witnessed("b", FIRST_STEP),
        { kind: "answerPrior", call: "b", step: LAST_STEP },
      ],
      { host: process },
    );
    expect(played.running).toBe(BOTH_USES_AND_OTHER);
    expect(played.closed).toBe(0);
    expect(played.violations).toEqual([]);
  },
  TEST_MS,
);
