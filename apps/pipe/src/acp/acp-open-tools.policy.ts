import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";

/*
 * The `agy` tool calls still open in a step, and which of them `agy`'s transcript means when it says a call went to
 * the background. The transcript gives that result no call id, only the task's name. Where the task's call is known
 * exactly (the turn drawer's record of it, or the launch witness's, `acp-task-lifecycle.service.ts`), that call is
 * the one, and no other. Where it is not, a command is settled only when it is the one command open, so nothing was
 * chosen: never by its title, its description, its age or its place. `agy` sends calls of one step in parallel, and
 * two open commands are left open until `agy` answers each itself. The one command open is the task's only once no
 * call of the turn is still to be announced (`acp-turn-background.service.ts`): `agy` can say a command went to the
 * background before it announces that command, while another command of its step is the one open.
 * A workflow run is settled as a command is. `agy` describes its task by the call's own `Description`, so of several
 * open calls the one run described so is the task's, unless a command open with it reads the same.
 * The native scheduler describes one-shot timers and recurring crons differently, but both are `schedule` calls, told
 * apart by the call's own arguments; a result that names none of them closes none.
 */

const COMMAND_KIND = "execute";
const SCHEDULE_TOOL_NAME = "schedule";
const WORKFLOW_TOOL_NAME = "run_workflow";

function isScheduleDescription(description: string): boolean {
  return description.startsWith("Timer:") || description.startsWith("Cron:");
}

function firstLineOf(text: string): string {
  return (text.split("\n")[0] ?? "").trim();
}

function scheduleKeyOfCall(update: JsonRecord): string | undefined {
  const raw = recordField(update, "rawInput");
  const prompt = stringField(raw, "Prompt");
  if (prompt === undefined) {
    return undefined;
  }
  const cron = stringField(raw, "CronExpression")?.trim();
  let label = "Timer:";
  if (cron !== undefined && cron.length > 0) {
    label = `Cron: ${cron}`;
  }
  return firstLineOf(`${label}, Prompt: ${prompt}`);
}

function openToolOf(update: JsonRecord): OpenTool {
  const name = stringField(update, "name") ?? "";
  let scheduleKey: string | undefined;
  if (name === SCHEDULE_TOOL_NAME) {
    scheduleKey = scheduleKeyOfCall(update);
  }
  return {
    name,
    title: stringField(update, "title") ?? "",
    kind: stringField(update, "kind") ?? "",
    scheduleKey,
    workflowKey: workflowKeyOfCall(name, update),
  };
}

/** What `agy` describes a workflow run's task by; nothing for any other call. */
function workflowKeyOfCall(name: string, update: JsonRecord): string | undefined {
  if (name !== WORKFLOW_TOOL_NAME) {
    return undefined;
  }
  return firstLineOf(stringField(recordField(update, "rawInput"), "Description") ?? "");
}

function scheduledToolOf(open: ReadonlyMap<string, OpenTool>, description: string): string | undefined {
  const promptAt = description.indexOf(", Prompt:");
  let key = description;
  if (description.startsWith("Timer:") && promptAt >= 0) {
    key = `Timer:${description.slice(promptAt)}`;
  }
  const schedules = [...open].filter(([, tool]) => tool.name === SCHEDULE_TOOL_NAME);
  const matches = schedules.filter(([, tool]) => tool.scheduleKey === key);
  const [match] = matches;
  if (matches.length === 1 && match !== undefined) {
    return match[0];
  }
  const [only] = schedules;
  if (schedules.length === 1 && only !== undefined) {
    return only[0];
  }
  return undefined;
}

/**
 * The open call that went to the background. `bound` is the call the task is known to be of, when that is known:
 * it is the answer if it is open, and nothing else is. With none known, a scheduled task can only settle a `schedule`
 * call, and a command's or a workflow run's result settles the one it can be of, or none.
 */
function backgroundedToolOf(
  open: ReadonlyMap<string, OpenTool>,
  description: string | undefined,
  bound?: string,
): string | undefined {
  if (bound !== undefined) {
    if (open.has(bound)) {
      return bound;
    }
    return undefined;
  }
  const wanted = firstLineOf(description ?? "");
  if (isScheduleDescription(wanted)) {
    return scheduledToolOf(open, wanted);
  }
  const released = [...open].filter(
    ([, tool]) => tool.kind === COMMAND_KIND || tool.workflowKey !== undefined,
  );
  const [only] = released;
  if (released.length === 1 && only !== undefined) {
    return only[0];
  }
  const described = released.filter(([, tool]) => (tool.workflowKey ?? firstLineOf(tool.title)) === wanted);
  const [run] = described;
  if (described.length === 1 && run?.[1].workflowKey !== undefined) {
    return run[0];
  }
  return undefined;
}

export { backgroundedToolOf, firstLineOf, isScheduleDescription, openToolOf };
