import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { arrayField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * `agy`'s background-task, subagent, timer and peer-message tools as the Claude Desktop cards whose fields
 * Desktop genuinely reads (audited against Desktop 6.28899.6's bundles; the full evidence table is in the
 * campaign scratchpad's row28-29 note):
 * - `manage_task` `status` -> `TaskOutput` (`task_id`): the renderer reads `input.task_id` and shows the
 *   result text, which is what `agy` returns (task status and log tail). `kill` -> `TaskStop`. `list` and
 *   `send_input` have no faithful card (`TaskList` is Claude's to-do list and reads structured `tasks[]`),
 *   so they keep `agy`'s name;
 * - `manage_subagents` `list` -> `ListAgents` (no input is read), `kill` of exactly one named subagent ->
 *   `TaskStop`. A kill of none, several or an unnamed id, and `kill_all`, name no single `task_id`, so
 *   they keep `agy`'s name;
 * - `schedule` is never mapped: a `ScheduleWakeup` or `CronCreate` card arms Desktop-side state (a pending
 *   loop wakeup that keeps an idle session from pausing, a lasting "cron made" flag) off any non-error
 *   result, including the placeholder a turn that ends early answers its unfinished calls with, and neither
 *   card can carry `TimerCondition`, `IsDaemon` or `ExactTiming`;
 * - `send_message` -> `SendMessage` (`to`, `message`), the two fields Desktop's peer-message card reads.
 */

function requiredTextOf(raw: JsonRecord, key: string): string | undefined {
  const value = stringField(raw, key);
  if (value !== undefined && value.length > 0) {
    return value;
  }
  return undefined;
}

function manageTaskCardOf(raw: JsonRecord, title: string): ToolCard | undefined {
  const action = stringField(raw, "Action");
  if (action !== "status" && action !== "kill") {
    return undefined;
  }
  const taskId = requiredTextOf(raw, "TaskId");
  if (taskId === undefined) {
    return undefined;
  }
  let name = "TaskStop";
  if (action === "status") {
    name = "TaskOutput";
  }
  return { name, input: wireObject([["task_id", taskId]]), title, trackedTask: undefined };
}

function manageSubagentsCardOf(raw: JsonRecord, title: string): ToolCard | undefined {
  const action = stringField(raw, "Action");
  if (action === "list") {
    return { name: "ListAgents", input: wireObject([]), title, trackedTask: undefined };
  }
  if (action !== "kill") {
    return undefined;
  }
  const ids = arrayField(raw, "ConversationIds");
  const [onlyId] = ids;
  if (ids.length !== 1 || typeof onlyId !== "string" || onlyId.length === 0) {
    return undefined;
  }
  return { name: "TaskStop", input: wireObject([["task_id", onlyId]]), title, trackedTask: undefined };
}

function sendMessageCardOf(raw: JsonRecord, title: string): ToolCard | undefined {
  const recipient = requiredTextOf(raw, "Recipient");
  const message = requiredTextOf(raw, "Message");
  if (recipient === undefined || message === undefined) {
    return undefined;
  }
  return {
    name: "SendMessage",
    input: wireObject([
      ["to", recipient],
      ["message", message],
    ]),
    title,
    trackedTask: undefined,
  };
}

/** True when `name` is one of the four `agy` task-family tools this policy owns, mapped or (like `schedule`) not. */
function isTaskToolName(name: string | undefined): boolean {
  return (
    name === "manage_task" || name === "manage_subagents" || name === "schedule" || name === "send_message"
  );
}

/**
 * The Claude card for one of `agy`'s `manage_task`, `manage_subagents` or `send_message` calls, or
 * `undefined` when no Claude card can be filled faithfully from the call's arguments.
 */
function taskCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const name = stringField(call, "name");
  if (name === "manage_task") {
    return manageTaskCardOf(raw, title);
  }
  if (name === "manage_subagents") {
    return manageSubagentsCardOf(raw, title);
  }
  if (name === "send_message") {
    return sendMessageCardOf(raw, title);
  }
  return undefined;
}

/** Subagent conversation id(s), or `"all"`, targeted by a `manage_subagents` `kill` / `kill_all` call. */
function subagentKillTargetOf(call: JsonRecord, raw: JsonRecord): readonly string[] | "all" | undefined {
  if (stringField(call, "name") !== "manage_subagents") {
    return undefined;
  }
  const action = stringField(raw, "Action");
  if (action === "kill_all") {
    return "all";
  }
  if (action !== "kill") {
    return undefined;
  }
  const ids = arrayField(raw, "ConversationIds").filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  if (ids.length === 0) {
    return undefined;
  }
  return ids;
}

export { isTaskToolName, subagentKillTargetOf, taskCardOf };
