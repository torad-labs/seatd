import { GONE_SUMMARY } from "../acp/acp-carried-launches.policy.ts";
import { type DesktopClearRequest, systemInitFrame } from "./desktop-translator.policy.ts";
import { userEchoFrame } from "./desktop-translator-turn.policy.ts";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

interface DesktopTaskRecord {
  readonly taskId: string;
  /** Scoped action target when the program supplies its own display row. */
  readonly target?: string;
  readonly toolUseId: string;
  readonly taskType: string;
  readonly description: string;
  readonly owner: string;
  readonly parent: string;
  readonly stop?: string | undefined;
}

function taskTypeFor(kind: string): "local_agent" | "local_workflow" | "local_bash" {
  if (kind === "subagent") {
    return "local_agent";
  }
  if (kind === "workflow") {
    return "local_workflow";
  }
  return "local_bash";
}

function taskStartedFrame(
  sessionId: string,
  task: DesktopTaskRecord,
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "task_started"],
      ["task_id", task.taskId],
      ["tool_use_id", task.toolUseId],
      ["task_type", task.taskType],
      ["description", task.description],
      ["is_backgrounded", true],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

function taskNotificationFrame(
  sessionId: string,
  task: DesktopTaskRecord,
  options: { readonly status: "completed" | "failed" | "stopped"; readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "task_notification"],
      ["task_id", task.taskId],
      ["tool_use_id", task.toolUseId],
      ["task_type", task.taskType],
      ["status", options.status],
      ["is_backgrounded", true],
      ["summary", `${task.description}: ${options.status}`],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

/**
 * A task that is gone with nobody left to say how it ended. A status would claim that, and Desktop has none for it: the
 * task is told to run no more, and is left out of the list of those that do.
 */
function taskLostFrame(
  sessionId: string,
  task: DesktopTaskRecord,
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "task_progress"],
      ["task_id", task.taskId],
      ["tool_use_id", task.toolUseId],
      ["task_type", task.taskType],
      ["description", task.description],
      ["is_backgrounded", true],
      ["summary", GONE_SUMMARY],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

function backgroundTasksChangedFrame(
  sessionId: string,
  tasks: readonly DesktopTaskRecord[],
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "background_tasks_changed"],
      [
        "tasks",
        tasks.map((task) =>
          wireObject([
            ["task_id", task.taskId],
            ["task_type", task.taskType],
            ["description", task.description],
            ["owner", task.owner],
          ]),
        ),
      ],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

function clearHandshakeFrames(
  clear: DesktopClearRequest,
  options: {
    readonly newSessionId: string;
    readonly model: string;
    readonly permissionMode: string;
    readonly capabilities: readonly string[];
    readonly timestamp: string;
    nextUuid(): string;
  },
): string[] {
  return [
    framedWire(
      wireObject([
        ["type", "conversation_reset"],
        ["new_conversation_id", options.newSessionId],
        ["uuid", options.newSessionId],
        ["trigger", "clear"],
        ["user_message_uuid", clear.uuid],
        ["timestamp", options.timestamp],
        ["session_id", clear.oldSessionId],
      ]),
    ),
    systemInitFrame({
      sessionId: options.newSessionId,
      uuid: options.nextUuid(),
      model: options.model,
      permissionMode: options.permissionMode,
      capabilities: options.capabilities,
    }),
    ...clearedFrames(clear, options),
  ];
}

/** The answer to one `/clear`: its echo in the new conversation and a result of no turn. */
function clearedFrames(
  clear: DesktopClearRequest,
  options: { readonly newSessionId: string; nextUuid(): string },
): string[] {
  return [
    userEchoFrame(options.newSessionId, clear.line, { uuid: clear.uuid }),
    framedWire(
      wireObject([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["num_turns", 0],
        ["result", ""],
        ["stop_reason", null],
        ["total_cost_usd", 0],
        ["user_message_uuid", clear.uuid],
        ["uuid", options.nextUuid()],
        ["session_id", options.newSessionId],
      ]),
    ),
  ];
}

export type { DesktopTaskRecord };
export {
  backgroundTasksChangedFrame,
  clearedFrames,
  clearHandshakeFrames,
  taskLostFrame,
  taskNotificationFrame,
  taskStartedFrame,
  taskTypeFor,
};
