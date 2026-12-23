import type { AcpAnswer, AgyCommand, JsonRecord, JsonValue, TurnEnd, TurnUsage } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure protocol helpers for `seatd-pipe --acp`: permission option picking, ACP `available_commands_update` parsing,
 * `session/prompt` usage/stop-reason extraction, and auth-required error wording.
 */

const AUTH_REQUIRED_CODE = -32_000;
/** Said of a settings change the session closed before agy answered; the session, not agy, refused it. */
const CLOSED_BEFORE_ANSWER = "session closed before agy answered";
/** Said of any Desktop control request still owed an answer when the session closes (`answerPendingControls`). */
const CLOSED_UNANSWERED = "session closed before the request was answered";
const AGY_SIGN_IN_HINT =
  "agy is signed in to no Google account. Run `agy acp --login` in a terminal, then start a new session.";

const EMPTY_USAGE: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/** What the agent says of itself as it starts. */
interface AgentTraits {
  readonly canTakeImages: boolean;
  /** Its finish names what the turn used, so one that names nothing is no ordinary finish (`isOwnFinish`). */
  readonly hasTurnUsage: boolean;
}

/** Reads the agent's `initialize` result. */
function agentTraitsOf(helloResult: JsonRecord): AgentTraits {
  const capabilities = recordField(helloResult, "agentCapabilities");
  const antigravity = recordField(recordField(capabilities, "_meta"), "antigravity");
  return {
    canTakeImages: recordField(capabilities, "promptCapabilities")?.image === true,
    hasTurnUsage: antigravity?.turnUsage === true,
  };
}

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

/** Reads `available_commands_update` commands into Desktop slash-command entries. */
function commandsOfUpdate(update: JsonRecord): readonly AgyCommand[] {
  const commands: AgyCommand[] = [];
  for (const entry of arrayField(update, "availableCommands")) {
    if (isJsonRecord(entry)) {
      const name = stringField(entry, "name");
      if (name !== undefined && name.length > 0) {
        const input = recordField(entry, "input");
        commands.push({
          name,
          description: stringField(entry, "description") ?? "",
          hint: stringField(input, "hint") ?? "",
        });
      }
    }
  }
  return commands;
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

/** A session/prompt answer covers every call in that prompt. Its own total includes any cache or thought tokens. */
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

/** Reads live context usage and window size from an ACP `usage_update` session update. */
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

/** Reads the stop reason from an ACP `session/prompt` answer. */
function stopReasonOf(result: JsonRecord): string | undefined {
  return stringField(result, "stopReason") ?? stringField(result, "stop_reason");
}

/** Human-readable reason when an ACP open/resume call fails or requires Google sign-in. */
function unusableReasonOf(answer: AcpAnswer, lastWords: string): string {
  if (answer.kind === "refused") {
    if (answer.code === AUTH_REQUIRED_CODE) {
      return AGY_SIGN_IN_HINT;
    }
    return `agy refused: ${answer.message}`;
  }
  if (lastWords.trim().length > 0) {
    return `agy exited: ${lastWords.trim()}`;
  }
  return AGY_SIGN_IN_HINT;
}

/**
 * Why `session/new` or `session/resume` left no session to open. A success whose reply named no session is a
 * malformed reply, not a sign-in, and says so.
 */
function unopenedReasonOf(answer: AcpAnswer, lastWords: string): string {
  if (answer.kind === "result") {
    return "agy answered session/new without a session id, so there is no session to open.";
  }
  return unusableReasonOf(answer, lastWords);
}

/** Whether `answer` indicates `agy` is signed out rather than missing the resumed session id. */
function isAuthRequired(answer: AcpAnswer): boolean {
  return answer.kind === "refused" && answer.code === AUTH_REQUIRED_CODE;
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

/** Extracts displayable result text from an ACP `tool_call_update`. */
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

export type { AgentTraits, PromptUsage };
export {
  AGY_SIGN_IN_HINT,
  AUTH_REQUIRED_CODE,
  agentTraitsOf,
  CLOSED_BEFORE_ANSWER,
  CLOSED_UNANSWERED,
  commandsOfUpdate,
  EMPTY_USAGE,
  hasNonZeroUsage,
  isAuthRequired,
  permissionOutcomeOf,
  pickPermissionOption,
  stopReasonOf,
  toolResultTextOf,
  unopenedReasonOf,
  unusableReasonOf,
  usageOfPromptResult,
  usageOfSessionUpdate,
};
