import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import type { ContextUsageInput } from "./acp-context.types.ts";
import { contextUsageResponse } from "./acp-context-usage.policy.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * The spare rows of `get_context_usage`: they never take the rows past the window, a compaction point at or past the
 * window is no compaction point, and the percentage stops at 100.
 */

const WINDOW = 1_048_576;
const COMPACT_AT = 512_000;
const FULL = 100;

function answerOf(input: Partial<ContextUsageInput>): JsonRecord | undefined {
  const frame = contextUsageResponse("ctx", {
    contextUsed: 0,
    window: WINDOW,
    compactAt: COMPACT_AT,
    model: "claude-antigravity--gem-4-neon",
    baseline: undefined,
    mcpTools: [],
    ruleFiles: [],
    appendedFiles: [],
    skills: [],
    ...input,
  });
  return recordField(recordField(frame, "response"), "response");
}

function rowTokens(answer: JsonRecord | undefined, id: string): number | undefined {
  const row = arrayField(answer, "categories")
    .filter(isJsonRecord)
    .find((entry) => stringField(entry, "id") === id);
  return numberField(row, "tokens");
}

function totalOf(answer: JsonRecord | undefined): number {
  return arrayField(answer, "categories")
    .filter(isJsonRecord)
    .reduce((sum, row) => sum + (numberField(row, "tokens") ?? 0), 0);
}

test("usage consumes free space then the buffer, saturating at 100 percent even beyond a smaller window", () => {
  // Sweep both sides of the threshold, including models for which it isn't inside the window.
  for (const window of [COMPACT_AT - 1, COMPACT_AT, WINDOW]) {
    const hasBuffer = window > COMPACT_AT;
    const limit = Math.min(COMPACT_AT, window);
    for (const used of [0, limit - 1, limit, limit + 1, window, window + 1, window * 2]) {
      const answer = answerOf({ window, contextUsed: used });
      const where = `used=${used}, window=${window}`;
      expect(answer?.isAutoCompactEnabled, where).toBe(hasBuffer);
      const free = Math.max(0, limit - used);
      const spare = Math.max(0, window - used);
      let threshold: number | undefined;
      let buffer: number | undefined;
      if (hasBuffer) {
        threshold = COMPACT_AT;
      }
      // Unlike free space, a fully consumed buffer has no category on the wire.
      if (spare > free) {
        buffer = spare - free;
      }
      expect(answer?.autoCompactThreshold, where).toBe(threshold);
      expect(rowTokens(answer, "free_space"), where).toBe(free);
      expect(rowTokens(answer, "autocompact_buffer"), where).toBe(buffer);
      expect(totalOf(answer), where).toBe(used + spare);
      expect(answer?.percentage, where).toBe(Math.min(FULL, Math.round((FULL * used) / window)));
    }
  }
});
