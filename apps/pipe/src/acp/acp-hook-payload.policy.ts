import type { JsonRecord, JsonValue, ToolCard } from "./acp.types.ts";
import { POST_TOOL_USE_FAILURE } from "./acp-hook-settings.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The JSON a Claude Code hook reads on stdin, built for an `agy` session as Claude Code builds it for its own: the
 * common fields (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`) and each event's own.
 * Splice's door scripts read `session_id`, `cwd` and `source` from SessionStart, and `tool_use_id` from the tool
 * events, so `/hooks/resume/door` binds the folder and `/hooks/foreground/door` tracks the tool in the foreground.
 * A tool's name and input are the Claude card the session shows Desktop (`acp-tool-cards.policy.ts`), so a matcher
 * written for Claude Code (`Bash`, `Edit|Write`) matches the same calls.
 */

/** Who the payload is about: the Desktop session, its folder and its transcript. */
interface HookPayloadBase {
  readonly sessionId: string;
  readonly cwd: string;
  readonly permissionMode: string;
  readonly transcriptPath: string | undefined;
}

function payloadRecordOf(
  base: HookPayloadBase,
  event: string,
  fields: readonly (readonly [string, JsonValue | undefined])[],
): JsonRecord {
  const common: readonly (readonly [string, JsonValue | undefined])[] = [
    ["session_id", base.sessionId],
    ["transcript_path", base.transcriptPath ?? ""],
    ["cwd", base.cwd],
    ["permission_mode", base.permissionMode],
    ["hook_event_name", event],
  ];
  return wireObject([...common, ...fields]);
}

function payloadOf(
  base: HookPayloadBase,
  event: string,
  fields: readonly (readonly [string, JsonValue | undefined])[],
): string {
  return JSON.stringify(payloadRecordOf(base, event, fields));
}

/** SessionStart, from `startup` (a new conversation) or `resume` (one Desktop resumed). */
function sessionStartPayload(base: HookPayloadBase, source: "startup" | "resume"): string {
  return payloadOf(base, "SessionStart", [["source", source]]);
}

function userPromptPayload(base: HookPayloadBase, prompt: string): string {
  return payloadOf(base, "UserPromptSubmit", [["prompt", prompt]]);
}

function preToolPayload(
  base: HookPayloadBase,
  call: { readonly id: string; readonly card: ToolCard },
): string {
  return payloadOf(base, "PreToolUse", [
    ["tool_name", call.card.name],
    ["tool_input", call.card.input],
    ["tool_use_id", call.id],
  ]);
}

/** PreToolUse for a tool Desktop serves, as Desktop's own hook reads it (`acp-desktop-check.service.ts`). */
function desktopToolInput(
  base: HookPayloadBase,
  call: {
    readonly toolUseId: string;
    readonly name: string;
    readonly input: JsonRecord;
    readonly serverName: string;
    /** The subagent that makes the call; none for the session's own. */
    readonly subagent: string | undefined;
  },
): JsonRecord {
  return payloadRecordOf(base, "PreToolUse", [
    ["tool_name", call.name],
    ["tool_input", call.input],
    ["tool_use_id", call.toolUseId],
    ["mcp_server", { name: call.serverName, source: "sdk" }],
    ["agent_id", call.subagent],
  ]);
}

/** PostToolUse, or PostToolUseFailure for a call `agy` reports failed or cancelled. */
function postToolPayload(
  base: HookPayloadBase,
  call: { readonly id: string; readonly card: ToolCard; readonly text: string; readonly isFailed: boolean },
): string {
  if (call.isFailed) {
    return payloadOf(base, POST_TOOL_USE_FAILURE, [
      ["tool_name", call.card.name],
      ["tool_input", call.card.input],
      ["tool_use_id", call.id],
      ["error", call.text],
    ]);
  }
  const response: JsonRecord = { output: call.text };
  return payloadOf(base, "PostToolUse", [
    ["tool_name", call.card.name],
    ["tool_input", call.card.input],
    ["tool_response", response],
    ["tool_use_id", call.id],
  ]);
}

/** Stop, with the turn's last assistant text; a Stop hook's block is not mapped, so it is never active again. */
function stopPayload(base: HookPayloadBase, lastAssistantMessage: string): string {
  return payloadOf(base, "Stop", [
    ["stop_hook_active", false],
    ["last_assistant_message", lastAssistantMessage],
  ]);
}

/** SessionEnd: Desktop closed the session's input (`other`, as Claude Code reports an end it has no name for). */
function sessionEndPayload(base: HookPayloadBase): string {
  return payloadOf(base, "SessionEnd", [["reason", "other"]]);
}

export type { HookPayloadBase };
export {
  desktopToolInput,
  postToolPayload,
  preToolPayload,
  sessionEndPayload,
  sessionStartPayload,
  stopPayload,
  userPromptPayload,
};
