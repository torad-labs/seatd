import { expect, test } from "bun:test";
import { CHECKPOINT_STEP } from "./_acp-compaction-world.ts";

import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for `agy` compacting its own context mid-conversation: the Claude transcript of the same
 * conversation ends there too, with `agy`'s summary as the start of what a model resuming it reads, so the
 * transcript never outgrows what `agy` itself holds. The compaction never lands between a tool call and its result.
 */

const PRE_TOKENS_OF_LINE = 520_585;

test("a cut CHECKPOINT preserves the pre-token count and its step", () => {
  const line =
    '{"step_index":446,"source":"SYSTEM","type":"CHECKPOINT","created_at":"2026-11-22T13:01:16Z","input_tokens":20309,"cache_read_tokens":500276,' +
    '"content":"# Resuming from a compaction","truncated_fields":["content"]}';

  expect(parseWakeupStepsFromChunk(line)).toEqual([
    {
      kind: "checkpoint",
      stepIndex: CHECKPOINT_STEP,
      summary: "# Resuming from a compaction",
      isTruncated: true,
      preTokens: PRE_TOKENS_OF_LINE,
      createdAtMs: Date.parse("2026-11-22T13:01:16Z"),
    },
  ]);
});
