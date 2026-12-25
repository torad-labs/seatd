import type { AgentAnswer, JsonRecord, JsonValue, TurnEnd, TurnUsage } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure protocol helpers for an agent's turns: permission option picking, a prompt's usage and stop reason, a call's
 * result as text, and what the person is told when `agy` does not run.
 */

const AUTH_REQUIRED_CODE = -32_000;
/** Said of a settings change the session closed before agy answered; the session, not agy, refused it. */
const CLOSED_BEFORE_ANSWER = "session closed before agy answered";
/** Said of any Desktop control request still owed an answer when the session closes (`answerPendingControls`). */
const CLOSED_UNANSWERED = "session closed before the request was answered";
const AGY_SIGN_IN_HINT =
  "agy is signed in to no Google account. Run `agy` in a terminal and sign in, then start a new session.";
/** Said of an `agy` that ended with no word of why: nothing says that its account had a part in it. */
const AGY_CRASHED = "it was killed or it crashed, and gave no reason";
/**
 * What `agy` itself says when it has no account: asked for its models, and started on its pipe (agy 1.6.3). An MCP
 * server that wants a sign-in of its own says other words, which are not these.
 */
const SIGNED_OUT =
  /Please sign in to view available models|authentication failed or timed out|Authentication required\. Please visit the URL to log in/u;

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

function hasNonZeroUsage(u: TurnUsage): boolean {
  return u.inputTokens + u.outputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens > 0;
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

/** `said` of an `agy` that does not run, with what to do about it where its words say that it has no account. */
function withSignInHint(said: string): string {
  if (SIGNED_OUT.test(said)) {
    return `${said}. ${AGY_SIGN_IN_HINT}`;
  }
  return said;
}

/** Why `agy` could not start, for the person, from what it said of that. */
function unstartedReasonOf(words: string): string {
  return withSignInHint(`agy could not start: ${words.trim() || AGY_CRASHED}`);
}

/** Why `agy` does not run, for the person. */
function unusableReasonOf(answer: AgentAnswer, lastWords: string): string {
  if (answer.kind === "refused") {
    return withSignInHint(`agy refused: ${answer.message}`);
  }
  return withSignInHint(`agy exited: ${lastWords.trim() || AGY_CRASHED}`);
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
  CLOSED_BEFORE_ANSWER,
  CLOSED_UNANSWERED,
  EMPTY_USAGE,
  hasNonZeroUsage,
  permissionOutcomeOf,
  pickPermissionOption,
  stopReasonOf,
  toolResultTextOf,
  unstartedReasonOf,
  unusableReasonOf,
  usageOfPromptResult,
  usageOfSessionUpdate,
};
