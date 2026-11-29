import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";

/*
 * The `agy` tool calls still open in a step, and which of them `agy`'s transcript means when it says a call went to
 * the background. For a command the transcript names it in `Task Description:` (its first line), which is the ACP
 * call's title, so a call is found by its command, never by its age alone: `agy` sends calls of one step in parallel.
 * For a timer the transcript writes `Timer: ...`, which is no call's title, so the call is the open one `agy` names
 * `schedule`. The kind `agy` gives that call has not been captured, so nothing here depends on it.
 */

const COMMAND_KIND = "execute";
const TIMER_TOOL_NAME = "schedule";
const TIMER_DESCRIPTION = "Timer:";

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

function oldestTimerOf(open: ReadonlyMap<string, OpenTool>): string | undefined {
  for (const [toolCallId, tool] of open) {
    if (tool.name === TIMER_TOOL_NAME) {
      return toolCallId;
    }
  }
  return undefined;
}

/**
 * The open call that went to the background. A timer's is the open `schedule` call and no other. A command's is the
 * one whose command is the transcript's description, else the oldest open command. Any other kind of call never runs
 * in the background, so it is never taken for one.
 */
function backgroundedToolOf(
  open: ReadonlyMap<string, OpenTool>,
  description: string | undefined,
): string | undefined {
  const wanted = firstLineOf(description ?? "");
  if (wanted.startsWith(TIMER_DESCRIPTION)) {
    return oldestTimerOf(open);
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

export { backgroundedToolOf, openToolOf };
