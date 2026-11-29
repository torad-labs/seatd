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
const PAST_COMPACT = 515_000;
const SMALL_WINDOW = 200_000;
const PAST_SMALL_WINDOW = 230_000;
const SMALL_CONTEXT = 50_000;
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

test("a context past the compaction point takes from the buffer, and the rows add up to the window", () => {
  const answer = answerOf({ contextUsed: PAST_COMPACT });
  expect(totalOf(answer)).toBe(WINDOW);
  expect(rowTokens(answer, "autocompact_buffer")).toBe(WINDOW - PAST_COMPACT);
  expect(rowTokens(answer, "free_space")).toBe(0);
});

test("a compaction point at or past the window is none: no buffer, no threshold, free space to the window", () => {
  const answer = answerOf({ contextUsed: SMALL_CONTEXT, window: SMALL_WINDOW });
  expect(answer?.isAutoCompactEnabled).toBe(false);
  expect(answer?.autoCompactThreshold).toBeUndefined();
  expect(rowTokens(answer, "autocompact_buffer")).toBeUndefined();
  expect(totalOf(answer)).toBe(SMALL_WINDOW);
});

test("the percentage stops at 100 when the context holds more than the window", () => {
  expect(
    answerOf({ contextUsed: PAST_SMALL_WINDOW, window: SMALL_WINDOW, compactAt: undefined })?.percentage,
  ).toBe(FULL);
});
