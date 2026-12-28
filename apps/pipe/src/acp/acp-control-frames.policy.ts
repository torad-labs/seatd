import type { AgyCommand, AgyRoster, JsonRecord, ToolCard } from "./acp.types.ts";
import { desktopModelOf } from "./acp-args.policy.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { CanUseToolMcpMetadata } from "./acp-mcp-cards.policy.ts";
import { mcpStatusRecordOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer } from "./acp-mcp-status.types.ts";
import { SHARED_FEATURE_NAMES } from "./acp-request-decisions.policy.ts";
import type { ActiveTaskSummary, TrackedTaskKind } from "./acp-task.types.ts";

/*
 * Control-plane and task frames for `seatd-pipe --agy`: `SDKControlResponse` (`initialize`, `mcp_status`, ok/error;
 * `get_context_usage` is `acp-context-usage.policy.ts`), outbound `can_use_tool` / `control_cancel_request` /
 * `mcp_message` requests (`elicitation` is `acp-elicitation-frames.policy.ts`), and `system` `task_*` / `background_tasks_changed` / `thinking_tokens` frames for Claude
 * Desktop.
 */

const OUTPUT_STYLE = "default";

function controlResponse(requestId: string, body: JsonRecord): JsonRecord {
  return {
    type: "control_response",
    response: { ...body, ...wireObject([["request_id", requestId]]) },
  };
}

function controlOk(requestId: string, response: JsonRecord = {}): JsonRecord {
  return controlResponse(requestId, { subtype: "success", response });
}

function controlError(requestId: string, error: string): JsonRecord {
  return controlResponse(requestId, { subtype: "error", error });
}

function desktopModelsOf(
  roster: AgyRoster | undefined,
  options: { readonly prefix: string; formatModelId?(id: string): string },
): readonly JsonRecord[] {
  if (roster === undefined) {
    return [];
  }
  const format = options.formatModelId ?? ((id: string): string => desktopModelOf(id, options.prefix));
  return roster.models.map((model) => ({
    value: format(model.id),
    displayName: model.label,
    description: model.label,
    supportsEffort: model.efforts.length > 0,
    supportedEffortLevels: [...model.efforts],
  }));
}

function commandListOf(commands: readonly AgyCommand[]): readonly JsonRecord[] {
  return commands.map(({ name, description, hint }) => ({ name, description, argumentHint: hint }));
}

function initializedResponse(
  requestId: string,
  options: {
    readonly commands: readonly AgyCommand[];
    readonly roster: AgyRoster | undefined;
    readonly prefix: string;
    readonly capabilities?: readonly string[];
    readonly hasAppliedMcp: boolean;
    readonly version: string;
    readonly permissionMode?: string | undefined;
    readonly pid?: number | undefined;
    formatModelId?(id: string): string;
  },
): JsonRecord {
  return controlOk(
    requestId,
    wireObject([
      ["commands", commandListOf(options.commands)],
      ["agents", []],
      ["output_style", OUTPUT_STYLE],
      ["available_output_styles", [OUTPUT_STYLE]],
      ["models", desktopModelsOf(options.roster, options)],
      ["account", {}],
      ["claude_code_version", options.version],
      ["capabilities", options.capabilities ?? SHARED_FEATURE_NAMES],
      ["current_permission_mode", options.permissionMode],
      ["session_state", "idle"],
      ["pid", options.pid],
      ["pending_permission_requests", []],
      ["pending_user_dialog_requests", []],
      ["pending_elicitation_requests", []],
      ["mcp_servers_applied", options.hasAppliedMcp],
    ]),
  );
}

function mcpStatusResponse(requestId: string, servers: readonly AppliedMcpServer[]): JsonRecord {
  return controlOk(requestId, { mcpServers: servers.map(mcpStatusRecordOf) });
}

function canUseToolRequest(
  requestId: string,
  options: {
    readonly toolUseId: string;
    readonly card: ToolCard;
    readonly isRuleAsk?: boolean | undefined;
    /** The subagent whose call it is, which may go on after the turn. */
    readonly agentId?: string | undefined;
    /** Asked while no turn runs, so the turns that come meanwhile leave it open. */
    readonly isBetweenTurns?: true | undefined;
    /** Why Desktop's own hook wants the person asked; none when no hook did. */
    readonly hookReason?: string | undefined;
  } & CanUseToolMcpMetadata,
): JsonRecord {
  let reasonType: string | undefined;
  let policyOnly = options.isServerPolicyAskOnly;
  let cause = options.askOnlyFalseCause;
  let rule: JsonRecord | undefined;
  if (options.hookReason !== undefined) {
    reasonType = "hook";
  }
  if (options.isRuleAsk === true) {
    reasonType = "rule";
    policyOnly = false;
    cause = "other";
    rule = wireObject([
      ["source", "flagSettings"],
      ["tool_name", options.card.name],
    ]);
  }
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    [
      "request",
      wireObject([
        ["subtype", "can_use_tool"],
        ["tool_name", options.card.name],
        ["input", options.card.input],
        ["tool_use_id", options.toolUseId],
        ["agent_id", options.agentId],
        ["is_between_turns", options.isBetweenTurns],
        ["title", options.card.title],
        ["display_name", options.card.name],
        ["mcp_server", options.mcpServer],
        ["server_policy_ask_only", policyOnly],
        ["ask_only_false_cause", cause],
        ["decision_reason", options.hookReason],
        ["decision_reason_type", reasonType],
        ["matched_ask_rule", rule],
      ]),
    ],
  ]);
}

function controlCancelRequest(requestId: string): JsonRecord {
  return wireObject([
    ["type", "control_cancel_request"],
    ["request_id", requestId],
  ]);
}

function mcpMessageRequest(
  requestId: string,
  options: { readonly serverName: string; readonly message: JsonRecord },
): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    [
      "request",
      wireObject([
        ["subtype", "mcp_message"],
        ["server_name", options.serverName],
        ["message", options.message],
      ]),
    ],
  ]);
}

/*
 * The frames of a task's row. None of them names a process id: Desktop keeps the `shell_pid` a `task_started` gives
 * it for its low-memory tracker, which may end that process, and which process is a command's is the launch
 * witness's to say (`acp-launch-witness.adapter.ts`), never a row's.
 */

function taskStartedFrame(
  context: FrameContext,
  options: {
    readonly taskId: string;
    readonly toolUseId: string;
    /**
     * The drawn tool call a task left of it is of, when the row is named for the task and not for that call. It is
     * on the session's wire only: `desktop-task-row-call.policy.ts` decides from it the call Desktop's row is under,
     * for the `desktop` translator on the Gemini route and where Codex's frames leave for Desktop, and Desktop is
     * sent that call as the row's tool use and never this field.
     */
    readonly ofCall?: string | undefined;
    readonly taskType: TrackedTaskKind;
    readonly description: string;
    readonly subagentType: string | undefined;
    readonly isBackgrounded: boolean;
  },
): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "task_started"],
    ["task_id", options.taskId],
    ["tool_use_id", options.toolUseId],
    ["of_tool_use_id", options.ofCall],
    ["task_type", options.taskType],
    ["description", options.description],
    ["subagent_type", options.subagentType],
    ["is_backgrounded", options.isBackgrounded],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function taskProgressFrame(
  context: FrameContext,
  options: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly taskType: TrackedTaskKind;
    readonly description: string;
    readonly isBackgrounded: boolean;
    readonly summary: string;
  },
): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "task_progress"],
    ["task_id", options.taskId],
    ["tool_use_id", options.toolUseId],
    ["task_type", options.taskType],
    ["description", options.description],
    ["is_backgrounded", options.isBackgrounded],
    ["summary", options.summary],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function taskNotificationFrame(
  context: FrameContext,
  options: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly taskType: TrackedTaskKind;
    readonly isBackgrounded: boolean;
    readonly status: "completed" | "failed" | "stopped";
    readonly summary: string;
  },
): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "task_notification"],
    ["task_id", options.taskId],
    ["tool_use_id", options.toolUseId],
    ["task_type", options.taskType],
    ["status", options.status],
    ["is_backgrounded", options.isBackgrounded],
    ["summary", options.summary],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

function backgroundTasksChangedFrame(context: FrameContext, tasks: readonly ActiveTaskSummary[]): JsonRecord {
  return wireObject([
    ["type", "system"],
    ["subtype", "background_tasks_changed"],
    [
      "tasks",
      tasks.map((task) =>
        wireObject([
          ["task_id", task.taskId],
          ["task_type", task.taskType],
          ["description", task.description],
        ]),
      ),
    ],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
  ]);
}

export {
  backgroundTasksChangedFrame,
  canUseToolRequest,
  controlCancelRequest,
  controlError,
  controlOk,
  initializedResponse,
  mcpMessageRequest,
  mcpStatusResponse,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
};
