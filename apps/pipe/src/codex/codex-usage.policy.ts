import type { JsonRecord, TurnUsage } from "../acp/acp.types.ts";
import type { ContextUsageInput } from "../acp/acp-context.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { numberField, recordField } from "../acp/acp-json.policy.ts";

/*
 * What Codex's `thread/tokenUsage/updated` says the thread holds, as Desktop's `TurnUsage` and context window.
 */

/**
 * Reads token usage and context window from `thread/tokenUsage/updated`. Codex counts cached and cache-written
 * tokens inside `inputTokens` (its `totalTokens` is input plus output), so input is reported net of them and the
 * sum is what the thread holds. Right after a compaction Codex reports no model call, only the thread's new size
 * in `totalTokens`: that size is the usage then, and `isCompactedSize` says it shrank there.
 */
function codexUsageOf(params: JsonRecord): {
  readonly usage: TurnUsage | undefined;
  readonly contextWindow: number | undefined;
  readonly isCompactedSize: boolean;
} {
  const tokenUsage = recordField(params, "tokenUsage");
  // "total" spans calls across the whole thread; it is neither the current window nor a turn.
  const last = recordField(tokenUsage, "last");
  const contextWindow = numberField(tokenUsage, "modelContextWindow");
  const input = numberField(last, "inputTokens");
  const cached = numberField(last, "cachedInputTokens") ?? 0;
  const cacheWrite = numberField(last, "cacheWriteInputTokens") ?? 0;
  const output = numberField(last, "outputTokens");
  const total = numberField(last, "totalTokens");
  if (
    total !== undefined &&
    Number.isSafeInteger(total) &&
    total > 0 &&
    [input, cached, cacheWrite, output].every((value) => value === undefined || value === 0)
  ) {
    return { usage: { ...EMPTY_USAGE, inputTokens: total }, contextWindow, isCompactedSize: true };
  }
  if (
    input === undefined ||
    output === undefined ||
    ![input, output, cached, cacheWrite].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    cached + cacheWrite > input ||
    (total !== undefined && total !== input + output)
  ) {
    return { usage: undefined, contextWindow, isCompactedSize: false };
  }
  const usage: TurnUsage = {
    inputTokens: input - cached - cacheWrite,
    outputTokens: output,
    cacheCreationInputTokens: cacheWrite,
    cacheReadInputTokens: cached,
  };
  return { usage, contextWindow, isCompactedSize: false };
}

/** The tokens a usage says the thread holds, counted as Desktop's context meter counts them. */
function contextTokensOf(usage: TurnUsage): number {
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens + usage.outputTokens;
}

/** Codex reports its thread's size and no split of it, so the answer is that size, unsplit, in Claude Code's shape. */
function codexContextInputOf(input: {
  readonly usage: TurnUsage;
  readonly window: number;
  readonly model: string;
}): ContextUsageInput {
  return {
    contextUsed: contextTokensOf(input.usage),
    window: input.window,
    compactAt: undefined,
    model: input.model,
    baseline: undefined,
    mcpTools: [],
    ruleFiles: [],
    appendedFiles: [],
    skills: [],
  };
}

export { codexContextInputOf, codexUsageOf, contextTokensOf };
