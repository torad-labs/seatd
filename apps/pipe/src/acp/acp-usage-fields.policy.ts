import type { JsonRecord, TurnUsage } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/* What a turn or a session used, in the two shapes Claude Code tells it: counts by kind, and the same by model. */

function usageCountsOf(usage: TurnUsage): JsonRecord {
  return wireObject([
    ["input_tokens", usage.inputTokens],
    ["output_tokens", usage.outputTokens],
    ["cache_creation_input_tokens", usage.cacheCreationInputTokens],
    ["cache_read_input_tokens", usage.cacheReadInputTokens],
  ]);
}

/** `window` is left out when nobody said how much context the model has. */
function modelUsageOf(model: string, usage: TurnUsage, window: number | undefined): JsonRecord {
  return {
    [model]: wireObject([
      ["inputTokens", usage.inputTokens],
      ["outputTokens", usage.outputTokens],
      ["cacheReadInputTokens", usage.cacheReadInputTokens],
      ["cacheCreationInputTokens", usage.cacheCreationInputTokens],
      ["webSearchRequests", 0],
      ["costUSD", 0],
      ["contextWindow", window],
    ]),
  };
}

export { modelUsageOf, usageCountsOf };
