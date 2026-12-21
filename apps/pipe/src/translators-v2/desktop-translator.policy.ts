import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { framedWire, parseWireLine, wireObject } from "./translator-wire.policy.ts";

const CLEAR_COMMAND_PATTERN = /^\/(?<name>[\w:-]+)(?=\s|$)/u;
const CLEAR_COMMAND_NAMES: ReadonlySet<string> = new Set(["clear", "reset", "new"]);
const PERCENT_SCALE = 100;

interface DesktopClearRequest {
  readonly uuid: string;
  readonly line: string;
  readonly oldSessionId: string;
  readonly fromGeneration: number;
}

function desktopTextOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function parseDesktopClear(
  line: string,
  options: { readonly record: Fields; readonly sessionId: string; readonly generation: number },
): DesktopClearRequest | undefined {
  const { record, sessionId, generation } = options;
  if (record.type !== "user" || typeof record.uuid !== "string" || record.uuid.length === 0) {
    return undefined;
  }
  if (isObject(record.origin) && record.origin.kind !== "human") {
    return undefined;
  }
  if (!isObject(record.message)) {
    return undefined;
  }
  const matched = CLEAR_COMMAND_PATTERN.exec(desktopTextOf(record.message.content).trim())?.groups?.name;
  if (matched === undefined || !CLEAR_COMMAND_NAMES.has(matched)) {
    return undefined;
  }
  return { uuid: record.uuid, line, oldSessionId: sessionId, fromGeneration: generation };
}

function controlOkFrame(requestId: string, response: Fields = {}): string {
  return framedWire({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", response],
    ]),
  });
}

function controlErrorFrame(requestId: string, error: string): string {
  return framedWire({
    type: "control_response",
    response: wireObject([
      ["subtype", "error"],
      ["request_id", requestId],
      ["error", error],
    ]),
  });
}

function systemInitFrame(options: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly capabilities: readonly string[];
}): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "init"],
      ["model", options.model],
      ["permissionMode", options.permissionMode],
      ["capabilities", [...options.capabilities]],
      ["uuid", options.uuid],
      ["session_id", options.sessionId],
    ]),
  );
}

function sessionStateFrame(
  sessionId: string,
  state: "running" | "idle" | "requires_action",
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "session_state_changed"],
      ["state", state],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

function userEchoFrame(sessionId: string, line: string, options: { readonly uuid: string }): string {
  return framedWire({
    ...(parseWireLine(line) ?? {}),
    ...wireObject([
      ["type", "user"],
      ["uuid", options.uuid],
      ["session_id", sessionId],
      ["parent_tool_use_id", null],
      ["isReplay", true],
    ]),
  });
}

function assistantTextFrame(sessionId: string, text: string, options: { readonly uuid: string }): string {
  return framedWire(
    wireObject([
      ["type", "assistant"],
      ["message", { role: "assistant", content: [{ type: "text", text }] }],
      ["parent_tool_use_id", null],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

function turnResultFrame(options: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly userMessageUuid?: string | undefined;
  readonly status: string;
  readonly reply: string | null;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly contextTokens?: number | undefined;
}): string {
  const isSuccess = options.status === "succeeded";
  let subtype = "error_during_execution";
  let stopReason: string | null = null;
  let errors: readonly string[] | undefined = [options.status];
  let resultText = options.status;
  if (isSuccess) {
    subtype = "success";
    stopReason = "end_turn";
    errors = undefined;
    resultText = options.reply ?? "";
  } else if (options.status === "interrupted") {
    stopReason = "interrupted";
  }
  return framedWire(
    wireObject([
      ["type", "result"],
      ["subtype", subtype],
      ["user_message_uuid", options.userMessageUuid],
      ["is_error", !isSuccess],
      ["num_turns", 1],
      ["result", resultText],
      ["stop_reason", stopReason],
      ["total_cost_usd", options.spendUsd],
      ["seatd_usage_tokens", options.tokens],
      ["seatd_context_tokens", options.contextTokens],
      ["errors", errors],
      ["uuid", options.uuid],
      ["session_id", options.sessionId],
    ]),
  );
}

function canUseToolFrame(options: {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly kind: "permission" | "question";
  readonly promptId: string;
  readonly tool?: string | undefined;
  readonly title?: string | undefined;
  readonly input?: Fields | undefined;
}): string {
  let toolName = "ToolPermission";
  if (options.kind === "question") {
    toolName = "AskUserQuestion";
  }
  if (options.tool !== undefined) {
    toolName = options.tool;
  }
  const toolInput =
    options.input ??
    wireObject([
      ["prompt", options.promptId],
      ["title", options.title],
    ]);
  return framedWire(
    wireObject([
      ["type", "control_request"],
      ["request_id", options.requestId],
      [
        "request",
        wireObject([
          ["subtype", "can_use_tool"],
          ["tool_name", toolName],
          ["tool_use_id", options.toolUseId],
          ["input", toolInput],
        ]),
      ],
    ]),
  );
}

function cancelCardFrame(requestId: string): string {
  return framedWire(
    wireObject([
      ["type", "control_cancel_request"],
      ["request_id", requestId],
    ]),
  );
}

function contextUsageReplyFrame(
  requestId: string,
  options: { readonly model: string; readonly contextTokens: number; readonly maxTokens: number },
): string {
  let percentage = 0;
  if (options.maxTokens > 0) {
    percentage = Math.min(
      PERCENT_SCALE,
      Math.round((options.contextTokens / options.maxTokens) * PERCENT_SCALE),
    );
  }
  return controlOkFrame(requestId, {
    totalTokens: options.contextTokens,
    maxTokens: options.maxTokens,
    percentage,
    model: options.model,
  });
}

export type { DesktopClearRequest };
export {
  assistantTextFrame,
  cancelCardFrame,
  canUseToolFrame,
  contextUsageReplyFrame,
  controlErrorFrame,
  controlOkFrame,
  desktopTextOf,
  parseDesktopClear,
  sessionStateFrame,
  systemInitFrame,
  turnResultFrame,
  userEchoFrame,
};
