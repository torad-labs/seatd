import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TurnUsage } from "../acp/acp.types.ts";
import { hasNonZeroUsage } from "../acp/acp-control.policy.ts";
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

/** How a turn's tokens by kind are marked when nothing says how many it was billed, or how full the context is. */
const UNBILLED = "unmetered";
const SECOND_MS = 1000;
/** How many milliseconds each unit of time has. A time in another unit is not told: Desktop would misread it. */
const MILLISECONDS: ReadonlyMap<string, number> = new Map([
  ["ms", 1],
  ["s", SECOND_MS],
]);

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

/**
 * How much more was used than was told before. A running total says it beside the total before it; the first one says it
 * only when it is of the turn alone, since a session's may count what came before anybody listened.
 */
function gainedIn(host: DesktopHost, { payload }: UsageFact): number | undefined {
  const { measurement, mode, provenance, quantity, scope, unit } = payload;
  if (mode !== "cumulative") {
    return quantity;
  }
  const total = JSON.stringify([scope, measurement, unit, provenance]);
  const before = host.totals.get(total);
  host.totals.set(total, quantity);
  if (before !== undefined) {
    return Math.max(0, quantity - before);
  }
  if (scope === host.activeTurn?.turn) {
    return quantity;
  }
  return undefined;
}

function addTo(before: number | undefined, gained: number | undefined, each = 1): number | undefined {
  if (gained === undefined) {
    return before;
  }
  return (before ?? 0) + gained * each;
}

function noteSpend(host: DesktopHost, { mode, quantity }: UsageFact["payload"]): void {
  if (mode === "incremental") {
    host.spendUsd += quantity;
  } else {
    host.spendUsd = quantity;
  }
}

function handleUsageFact(host: DesktopHost, fact: UsageFact): void {
  const { parents, payload } = fact;
  const { measurement, mode, quantity, model, limit, unit } = payload;
  if (measurement === "context") {
    host.contextTokens = quantity;
    host.contextWindow = limit ?? host.contextWindow;
  } else if (measurement === "spend") {
    noteSpend(host, payload);
  }
  const gained = gainedIn(host, fact);
  const { activeTurn } = host;
  // What is told of another turn, such as one that is over, is not this one's.
  if (activeTurn === undefined || !parents.includes(activeTurn.fact)) {
    return;
  }
  const { use } = activeTurn;
  use.model = model ?? use.model;
  use.window = payload.contextWindow ?? use.window;
  if (mode !== "cumulative" || payload.scope === activeTurn.turn) {
    use.counts = countsIn(payload) ?? use.counts;
  }
  if (measurement === "tokens") {
    use.tokens = addTo(use.tokens, gained);
  } else if (measurement === "time" && MILLISECONDS.has(unit)) {
    use.durationMs = addTo(use.durationMs, gained, MILLISECONDS.get(unit));
  } else if (measurement === "context") {
    use.window = limit;
  }
}

/** What a turn used, as its result says it: each figure only when the program told it. */
function usedFieldsOf(use: TurnUse, contextTokens: number | undefined): Fields {
  const { model, counts = NOTHING_COUNTED, window, tokens, durationMs } = use;
  let source: string | undefined;
  if (tokens !== undefined) {
    source = BILLED;
  } else if (contextTokens === undefined && hasNonZeroUsage(counts)) {
    source = UNBILLED;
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
