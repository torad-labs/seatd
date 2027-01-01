import type { JsonRecord, JsonValue, TurnEnd, TurnUsage } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure protocol helpers for an agent's turns: permission option picking, a prompt's usage and stop reason, a call's
 * result as text, and what the person is told when `agy` does not run.
 */

const AUTH_REQUIRED_CODE = -32_000;

const EMPTY_USAGE: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/** Desktop decided this request only. A standing ACP decision would also govern future calls. */
function pickPermissionOption(options: readonly JsonValue[], kind: "allow" | "reject"): string | undefined {
  const records = options.filter(isJsonRecord);
  const once = records.find((entry) => stringField(entry, "kind") === `${kind}_once`);
  return stringField(once, "optionId");
}

/** Formats an ACP `session/request_permission` response body for a chosen option id or cancellation. */
function permissionOutcomeOf(optionId: string | undefined): JsonRecord {
  if (optionId === undefined) {
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId } };
}

type PromptUsage = Pick<TurnEnd, "usage" | "promptTokens">;

/** Omitted optional cache buckets contribute nothing; malformed counters cannot prove a total. */
function countOf(record: JsonRecord, keys: readonly string[], absent?: number): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined) {
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
      return undefined;
    }
  }
  return absent;
}

/** How full the context is, as Desktop's meter counts it: a model call's input, cached or not, and its output. */
function contextSizeOf(usage: TurnUsage): number {
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens + usage.outputTokens;
}

function hasNonZeroUsage(usage: TurnUsage): boolean {
  return contextSizeOf(usage) > 0;
}

/** Preserve partial counters for Desktop, but only a complete split can stand in for a missing total. */
function splitUsageOf(usage: JsonRecord): { readonly usage: TurnUsage; readonly total: number | undefined } {
  const input = countOf(usage, ["inputTokens", "input_tokens"]);
  const output = countOf(usage, ["outputTokens", "output_tokens"]);
  const written = countOf(
    usage,
    ["cacheCreationInputTokens", "cachedWriteTokens", "cache_creation_input_tokens"],
    0,
  );
  const read = countOf(usage, ["cacheReadInputTokens", "cachedReadTokens", "cache_read_input_tokens"], 0);
  let total: number | undefined;
  if (input !== undefined && output !== undefined && written !== undefined && read !== undefined) {
    total = input + output + written + read;
  }
  return {
    total,
    usage: {
      inputTokens: input ?? 0,
      outputTokens: output ?? 0,
      cacheCreationInputTokens: written ?? 0,
      cacheReadInputTokens: read ?? 0,
    },
  };
}

/** The answer to a prompt covers every call it made. Its own total includes any cache or thought tokens. */
function usageOfPromptResult(result: JsonRecord): PromptUsage {
  const counters = recordField(result, "usage");
  if (counters === undefined) {
    return { usage: EMPTY_USAGE };
  }
  const split = splitUsageOf(counters);
  const total = countOf(counters, ["totalTokens", "total_tokens"], split.total);
  return {
    usage: split.usage,
    ...(total !== undefined && total > 0 && Number.isSafeInteger(total) && { promptTokens: total }),
  };
}

/** Reads live context usage and window size from a `usage_update` session update. */
function usageOfSessionUpdate(update: JsonRecord): {
  readonly usage: TurnUsage | undefined;
  readonly contextWindow: number | undefined;
} {
  const size = numberField(update, "size");
  let contextWindow: number | undefined;
  if (size !== undefined && size > 0) {
    contextWindow = size;
  }
  const used = countOf(update, ["used"]);
  if (used !== undefined) {
    return { usage: { ...EMPTY_USAGE, inputTokens: used }, contextWindow };
  }
  const split = splitUsageOf(update);
  if (split.total !== undefined && Number.isSafeInteger(split.total)) {
    return { usage: split.usage, contextWindow };
  }
  return { usage: undefined, contextWindow };
}

/** Reads the stop reason from the answer to a prompt. */
function stopReasonOf(result: JsonRecord): string | undefined {
  return stringField(result, "stopReason") ?? stringField(result, "stop_reason");
}

function contentEntryTextOf(entry: JsonRecord): string | undefined {
  const kind = stringField(entry, "type");
  if (kind === "content") {
    return stringField(recordField(entry, "content"), "text");
  }
  if (kind === "diff") {
    return `Updated ${stringField(entry, "path") ?? ""}`;
  }
  return undefined;
}

/** Extracts displayable result text from a `tool_call_update`. */
function toolResultTextOf(call: JsonRecord): string {
  const parts: string[] = [];
  for (const entry of arrayField(call, "content").filter(isJsonRecord)) {
    const text = contentEntryTextOf(entry);
    if (text !== undefined) {
      parts.push(text);
    }
  }
  if (parts.length > 0) {
    return parts.join("\n");
  }
  const output = call.rawOutput;
  if (typeof output === "string") {
    return output;
  }
  if (output !== undefined && output !== null) {
    return JSON.stringify(output);
  }
  return "";
}

export type { PromptUsage };
export {
  AUTH_REQUIRED_CODE,
  contextSizeOf,
  EMPTY_USAGE,
  hasNonZeroUsage,
  permissionOutcomeOf,
  pickPermissionOption,
  stopReasonOf,
  toolResultTextOf,
  usageOfPromptResult,
  usageOfSessionUpdate,
};
