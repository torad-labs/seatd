import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { usageOfPromptResult } from "./acp-control.policy.ts";

/*
 * What a turn is said to have spent: the agent's own total, or the sum of its counters when it gives each of them. A
 * total that cannot be proven is left out rather than guessed.
 */

const INPUT = 21_662;
const OUTPUT = 826;
const CACHE_READ = 16_583;
const SPLIT: JsonRecord = { inputTokens: INPUT, outputTokens: OUTPUT };
const TOTAL: number = INPUT + OUTPUT;

test("a turn's total is the one it states, or else the sum of its counters", () => {
  for (const [what, usage, total] of [
    ["no breakdown", { totalTokens: TOTAL }, TOTAL],
    ["overlapping counters", { ...SPLIT, totalTokens: TOTAL, cachedReadTokens: CACHE_READ }, TOTAL],
    ["every counter and no total", { ...SPLIT, cacheReadInputTokens: CACHE_READ }, TOTAL + CACHE_READ],
  ] as const) {
    expect(usageOfPromptResult({ usage }).promptTokens, what).toBe(total);
  }
});

test("a turn whose counters are missing, malformed or out of range does not prove spend", () => {
  for (const [what, usage] of [
    ["missing output", { inputTokens: INPUT }],
    ["malformed cache writes", { ...SPLIT, cachedWriteTokens: "missing" }],
    ["negative cache reads", { ...SPLIT, cachedReadTokens: -1 }],
    ["a zero total", { ...SPLIT, totalTokens: 0 }],
    ["an unsafe total", { ...SPLIT, totalTokens: Number.MAX_SAFE_INTEGER + 1 }],
  ] as const) {
    expect(usageOfPromptResult({ usage }), what).not.toHaveProperty("promptTokens");
  }
});
