import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";

/*
 * The `agy` tool calls still open in a step, and which of them `agy`'s transcript means when it says a call went to
 * the background. For a command the transcript names it in `Task Description:` (its first line), which is the ACP
 * call's title, so a call is found by its command, never by its age alone: `agy` sends calls of one step in parallel.
 * The native scheduler describes one-shot timers and recurring crons differently, but both are `schedule` calls.
 * Neither result belongs to a shell command that was opened alongside it.
 */

const COMMAND_KIND = "execute";
const SCHEDULE_TOOL_NAME = "schedule";

function isScheduleDescription(description: string): boolean {
  return description.startsWith("Timer:") || description.startsWith("Cron:");
}

function openToolOf(update: JsonRecord): OpenTool {
  return {
    name: stringField(update, "name") ?? "",
    title: stringField(update, "title") ?? "",
    kind: stringField(update, "kind") ?? "",
  };
}

function firstLineOf(text: string): string {
  return (text.split("\n")[0] ?? "").trim();
}

function oldestScheduleOf(open: ReadonlyMap<string, OpenTool>): string | undefined {
  for (const [toolCallId, tool] of open) {
    if (tool.name === SCHEDULE_TOOL_NAME) {
      return toolCallId;
    }
  }
  return undefined;
}

/**
 * The open call that went to the background. A scheduled task can only settle a `schedule` call. A command's
 * result settles the matching command, or the oldest open command when its description does not match.
 */
function backgroundedToolOf(
  open: ReadonlyMap<string, OpenTool>,
  description: string | undefined,
): string | undefined {
  const wanted = firstLineOf(description ?? "");
  if (isScheduleDescription(wanted)) {
    return oldestScheduleOf(open);
  }
  let oldestCommand: string | undefined;
  for (const [toolCallId, tool] of open) {
    if (wanted.length > 0 && firstLineOf(tool.title) === wanted) {
      return toolCallId;
    }
    if (oldestCommand === undefined && tool.kind === COMMAND_KIND) {
      oldestCommand = toolCallId;
    }
  }
  return oldestCommand;
}

export { backgroundedToolOf, isScheduleDescription, openToolOf };
