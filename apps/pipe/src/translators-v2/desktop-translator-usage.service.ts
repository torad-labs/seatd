import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TurnUsage } from "../acp/acp.types.ts";
import { modelUsageOf, usageCountsOf } from "../acp/acp-usage-fields.policy.ts";
import type { DesktopHost, TurnUse } from "./desktop-translator.types.ts";
import { wireObject } from "./translator-wire.policy.ts";

/* What the turns of a session used, as the program tells it and as Desktop is told it. */

const NOTHING_COUNTED: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};
/** How the count of all a turn was billed is marked, so that whoever meters the result reads it. */
const BILLED = "acp-prompt";

type UsageFact = Extract<CoreFact, { readonly name: "usage" }>;

function countsIn({ parts }: UsageFact["payload"]): TurnUsage | undefined {
  if (parts === undefined) {
    return undefined;
  }
  return {
    inputTokens: parts.input,
    outputTokens: parts.output,
    cacheCreationInputTokens: parts.cacheWritten,
    cacheReadInputTokens: parts.cacheRead,
  };
}

function handleUsageFact(host: DesktopHost, { parents, payload }: UsageFact): void {
  const { measurement, quantity, model, limit } = payload;
  if (measurement === "context") {
    host.contextTokens = quantity;
    host.contextWindow = limit ?? host.contextWindow;
  } else if (measurement === "spend") {
    host.spendUsd = quantity;
  }
  const { activeTurn } = host;
  // What is told of another turn, such as one that is over, is not this one's.
  if (activeTurn === undefined || !parents.includes(activeTurn.fact)) {
    return;
  }
  const { use } = activeTurn;
  use.model = model ?? use.model;
  use.counts = countsIn(payload) ?? use.counts;
  if (measurement === "tokens") {
    use.tokens = (use.tokens ?? 0) + quantity;
  } else if (measurement === "time") {
    use.durationMs = (use.durationMs ?? 0) + quantity;
  } else if (measurement === "context") {
    use.window = limit;
  }
}

/** What a turn used, as its result says it: each figure only when the program told it. */
function usedFieldsOf(use: TurnUse): Fields {
  const { model, counts = NOTHING_COUNTED, window, tokens, durationMs } = use;
  let source: string | undefined;
  if (tokens !== undefined) {
    source = BILLED;
  }
  const billed: readonly (readonly [string, unknown])[] = [
    ["duration_ms", durationMs],
    ["duration_api_ms", durationMs],
    ["seatd_usage_source", source],
    ["seatd_usage_tokens", tokens],
  ];
  if (model === undefined) {
    return wireObject(billed);
  }
  return wireObject([
    ...billed,
    ["usage", usageCountsOf(counts)],
    ["modelUsage", modelUsageOf(model, counts, window)],
    ["permission_denials", []],
  ]);
}

/** What the last turn used by model, which is what Desktop asks of a session. */
function sessionUsageOf(use: TurnUse | undefined): Fields {
  if (use?.model === undefined || use.counts === undefined) {
    return {};
  }
  return modelUsageOf(use.model, use.counts, use.window);
}

export { handleUsageFact, sessionUsageOf, usedFieldsOf };
