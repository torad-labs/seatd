import type { AcpAnswer, AgyCommand, JsonRecord, JsonValue, TurnUsage } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure protocol helpers for `seatd-pipe --acp`: permission option picking, ACP `available_commands_update` parsing,
 * `session/prompt` usage/stop-reason extraction, and auth-required error wording.
 */

const AUTH_REQUIRED_CODE = -32_000;
const AGY_SIGN_IN_HINT =
  "agy is signed in to no Google account. Run `agy acp --login` in a terminal, then start a new session.";

const EMPTY_USAGE: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

/** Picks the offered ACP permission option matching `kind` (`allow` or `reject`), preferring `*_once` first. */
function pickPermissionOption(options: readonly JsonValue[], kind: "allow" | "reject"): string | undefined {
  const records = options.filter(isJsonRecord);
  const once = records.find((entry) => stringField(entry, "kind") === `${kind}_once`);
  if (once !== undefined) {
    return stringField(once, "optionId");
  }
  const prefixed = records.find((entry) => stringField(entry, "kind")?.startsWith(kind) === true);
  return stringField(prefixed, "optionId");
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

/**
 * Reads token usage counters from an ACP `session/prompt` answer when present: the turn's spend, summed over every
 * model call (`agy` names its cached counts `cachedReadTokens` and `cachedWriteTokens`), never a context size.
 */
function usageOfPromptResult(result: JsonRecord): TurnUsage {
  const usage = recordField(result, "usage");
  if (usage === undefined) {
    return EMPTY_USAGE;
  }
  return {
    inputTokens: numberField(usage, "inputTokens") ?? numberField(usage, "input_tokens") ?? 0,
    outputTokens: numberField(usage, "outputTokens") ?? numberField(usage, "output_tokens") ?? 0,
    cacheCreationInputTokens:
      numberField(usage, "cacheCreationInputTokens") ??
      numberField(usage, "cachedWriteTokens") ??
      numberField(usage, "cache_creation_input_tokens") ??
      0,
    cacheReadInputTokens:
      numberField(usage, "cacheReadInputTokens") ??
      numberField(usage, "cachedReadTokens") ??
      numberField(usage, "cache_read_input_tokens") ??
      0,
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
  const input = numberField(update, "inputTokens") ?? numberField(update, "input_tokens");
  const output = numberField(update, "outputTokens") ?? numberField(update, "output_tokens");
  const cacheRead =
    numberField(update, "cacheReadInputTokens") ?? numberField(update, "cache_read_input_tokens");
  const cacheCreate =
    numberField(update, "cacheCreationInputTokens") ?? numberField(update, "cache_creation_input_tokens");
  if (input !== undefined || output !== undefined || cacheRead !== undefined || cacheCreate !== undefined) {
    return {
      usage: {
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
        cacheCreationInputTokens: cacheCreate ?? 0,
        cacheReadInputTokens: cacheRead ?? 0,
      },
      contextWindow,
    };
  }
  const used = numberField(update, "used");
  if (used !== undefined && used >= 0) {
    return {
      usage: {
        inputTokens: used,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      },
      contextWindow,
    };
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

export {
  AGY_SIGN_IN_HINT,
  AUTH_REQUIRED_CODE,
  commandsOfUpdate,
  EMPTY_USAGE,
  isAuthRequired,
  permissionOutcomeOf,
  pickPermissionOption,
  stopReasonOf,
  toolResultTextOf,
  unusableReasonOf,
  usageOfPromptResult,
  usageOfSessionUpdate,
};
