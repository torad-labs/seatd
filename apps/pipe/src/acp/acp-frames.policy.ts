import type { JsonRecord, JsonValue, SessionLook, TurnEnd, TurnUsage } from "./acp.types.ts";
import { hasNonZeroUsage } from "./acp-control.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { SHARED_FEATURE_NAMES } from "./acp-request-decisions.policy.ts";
import { STOPPED_REASON, stoppedResultFieldsOf } from "./acp-stop-reason.policy.ts";

/*
 * Turn and session stream-json frames for `seatd-pipe --acp`: `system init`, `user` replay, `stream_event`,
 * `assistant`, `tool_result`, and `result`. Control and subagent task frames live in `acp-control-frames.policy.ts`.
 */

const OUTPUT_STYLE = "default";
const CLAUDE_TOOL_NAMES: readonly string[] = ["Bash", "Edit", "Write", "Read", "Grep", "WebFetch", "Task"];

interface FrameContext {
  readonly sessionId: string;
  uuid(): string;
}

function systemInitFrame(context: FrameContext, look: SessionLook): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "init"],
    ["cwd", look.cwd],
    ["model", look.model],
    ["tools", [...CLAUDE_TOOL_NAMES]],
    ["mcp_servers", look.mcpServers.map((server) => ({ name: server.name, status: server.status }))],
    ["permissionMode", look.permissionMode],
    ["slash_commands", look.commands.map((command) => command.name)],
    ["output_style", OUTPUT_STYLE],
    ["skills", [...(look.skills ?? [])]],
    ["plugins", []],
    ["agents", []],
    ["claude_code_version", look.version],
    ["capabilities", look.capabilities ?? SHARED_FEATURE_NAMES],
    ["apiKeySource", "none"],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function userReplayFrame(
  sessionId: string,
  line: JsonRecord,
  options: { readonly uuid: string },
): JsonRecord {
  return {
    ...line,
    ...wireObject([
      ["uuid", options.uuid],
      ["session_id", sessionId],
      ["isReplay", true],
    ]),
  };
}

function streamEventFrame(context: FrameContext, event: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "stream_event"],
    ["event", event],
    ["parent_tool_use_id", null],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function assistantFrame(
  sessionId: string,
  message: JsonRecord,
  options: { readonly uuid: string; readonly parentToolUseId?: string | null | undefined },
): JsonRecord {
  return wireObject([
    ["type", "assistant"],
    ["message", message],
    ["parent_tool_use_id", options.parentToolUseId ?? null],
    ["uuid", options.uuid],
    ["session_id", sessionId],
  ]);
}

const FAILED_TOOL_TEXT = "Tool failed";

/**
 * One `tool_result` block. A failed call that said nothing still says it failed: the Messages API refuses an error
 * result with empty content, and one such block in a transcript makes the whole conversation unusable there.
 */
function toolResultBlockOf(
  toolUseId: string,
  result: { text: string; isError: boolean; content?: readonly JsonRecord[] | undefined },
): JsonRecord {
  let { text } = result;
  if (result.isError && text.trim().length === 0) {
    text = FAILED_TOOL_TEXT;
  }
  return wireObject([
    ["type", "tool_result"],
    ["tool_use_id", toolUseId],
    ["content", result.content ?? text],
    ["is_error", result.isError],
  ]);
}

function toolResultFrame(
  sessionId: string,
  content: readonly JsonValue[],
  options: { readonly uuid: string; readonly toolResult?: JsonRecord | undefined },
): JsonRecord {
  return wireObject([
    ["type", "user"],
    ["tool_use_result", options.toolResult],
    ["message", { role: "user", content }],
    ["parent_tool_use_id", null],
    ["uuid", options.uuid],
    ["session_id", sessionId],
  ]);
}

/**
 * How the turn ended, as its result says it: a stopped turn as Claude Code ends one (`acp-stop-reason.policy.ts`).
 */
function endingOf(end: TurnEnd): {
  readonly subtype: string;
  readonly errors: readonly string[] | undefined;
  readonly terminalReason: string | undefined;
} {
  if (end.stopReason === STOPPED_REASON) {
    return stoppedResultFieldsOf({ error: end.error, isToolCut: end.isToolCut === true });
  }
  if (end.error !== undefined) {
    return { subtype: "success", errors: [end.error], terminalReason: undefined };
  }
  return { subtype: "success", errors: undefined, terminalReason: undefined };
}

function resultFrame(context: FrameContext, end: TurnEnd): JsonRecord {
  const usage = wireObject([
    ["input_tokens", end.usage.inputTokens],
    ["output_tokens", end.usage.outputTokens],
    ["cache_creation_input_tokens", end.usage.cacheCreationInputTokens],
    ["cache_read_input_tokens", end.usage.cacheReadInputTokens],
  ]);
  const modelUsage = {
    [end.model]: wireObject([
      ["inputTokens", end.usage.inputTokens],
      ["outputTokens", end.usage.outputTokens],
      ["cacheReadInputTokens", end.usage.cacheReadInputTokens],
      ["cacheCreationInputTokens", end.usage.cacheCreationInputTokens],
      ["webSearchRequests", 0],
      ["costUSD", 0],
      ["contextWindow", end.window],
    ]),
  };
  let { contextTokens } = end;
  if (contextTokens !== undefined && (!Number.isSafeInteger(contextTokens) || contextTokens <= 0)) {
    contextTokens = undefined;
  }
  let promptSource: string | undefined;
  if (end.promptTokens !== undefined) {
    promptSource = "acp-prompt";
  } else if (contextTokens === undefined && hasNonZeroUsage(end.usage)) {
    // A directly launched bridge can carry a previous call's Desktop counters without a context sample.
    promptSource = "unmetered";
  }
  const { subtype, errors, terminalReason } = endingOf(end);
  return wireObject([
    ["type", "result"],
    ["subtype", subtype],
    ["user_message_uuid", end.userMessageUuid],
    ["is_error", errors !== undefined],
    ["duration_ms", end.durationMs],
    ["duration_api_ms", end.durationMs],
    ["num_turns", 1],
    ["result", end.error ?? ""],
    ["stop_reason", end.stopReason ?? null],
    ["terminal_reason", terminalReason],
    ["total_cost_usd", 0],
    ["usage", usage],
    ["seatd_usage_source", promptSource],
    ["seatd_usage_tokens", end.promptTokens],
    ["seatd_context_tokens", contextTokens],
    ["modelUsage", modelUsage],
    ["permission_denials", []],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
    ["errors", errors],
  ]);
}

function errorResultFrame(context: FrameContext, error: string, userMessageUuid?: string): JsonRecord {
  return wireObject([
    ["type", "result"],
    ["subtype", "error_during_execution"],
    ["user_message_uuid", userMessageUuid],
    ["is_error", true],
    ["duration_ms", 0],
    ["duration_api_ms", 0],
    ["num_turns", 0],
    ["result", error],
    ["errors", [error]],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function thinkingTokensFrame(context: FrameContext): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "thinking_tokens"],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function sessionStateChangedFrame(
  context: FrameContext,
  state: "running" | "idle" | "requires_action",
): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "session_state_changed"],
    ["state", state],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

/** Answers Claude Desktop's `get_binary_version` control request for launcher version verification. */
function binaryVersionResponse(requestId: string, version: string): JsonRecord {
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", { version }],
    ]),
  };
}

/** Answers Claude Desktop's `get_usage` control request with `session.model_usage` totals. */
function sessionUsageResponse(
  requestId: string,
  options: { readonly usage: TurnUsage; readonly model: string; readonly contextWindow: number },
): JsonRecord {
  const hasUsage =
    options.usage.inputTokens > 0 ||
    options.usage.outputTokens > 0 ||
    options.usage.cacheReadInputTokens > 0 ||
    options.usage.cacheCreationInputTokens > 0;
  let modelUsage: JsonRecord = {};
  if (hasUsage && options.model.length > 0) {
    modelUsage = {
      [options.model]: wireObject([
        ["inputTokens", options.usage.inputTokens],
        ["outputTokens", options.usage.outputTokens],
        ["cacheReadInputTokens", options.usage.cacheReadInputTokens],
        ["cacheCreationInputTokens", options.usage.cacheCreationInputTokens],
        ["webSearchRequests", 0],
        ["costUSD", 0],
        ["contextWindow", options.contextWindow],
      ]),
    };
  }
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      [
        "response",
        wireObject([
          [
            "session",
            wireObject([
              ["total_cost_usd", 0],
              ["total_api_duration_ms", 0],
              ["total_duration_ms", 0],
              ["total_lines_added", 0],
              ["total_lines_removed", 0],
              ["model_usage", modelUsage],
            ]),
          ],
          ["subscription_type", null],
          ["rate_limits_available", false],
          ["rate_limits", null],
          ["behaviors", null],
        ]),
      ],
    ]),
  };
}

export type { FrameContext };
export {
  assistantFrame,
  binaryVersionResponse,
  CLAUDE_TOOL_NAMES,
  errorResultFrame,
  resultFrame,
  sessionStateChangedFrame,
  sessionUsageResponse,
  streamEventFrame,
  systemInitFrame,
  thinkingTokensFrame,
  toolResultBlockOf,
  toolResultFrame,
  userReplayFrame,
};
