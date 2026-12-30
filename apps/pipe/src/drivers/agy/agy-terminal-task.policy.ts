import { numberField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Observation } from "../../stream/operation.types.ts";

const TASK_LAUNCH =
  /^Created At: [^\n]+\nTool is running as a background task with task id: (?<value>[a-f0-9-]+\/task-\d+)\n/u;
const TASK_NOTE =
  /<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=(?<task>[a-f0-9-]+\/task-(?<index>\d+)) priority=\S+ content=Task id "\k<task>" finished with result:\n(?:A pre-tool hook changed the arguments of this tool call before it ran\. Changed: CommandLine\.\n\n)?Duration: [^\n]+\nCommand exited with code (?<code>\d+)\./u;

/** Match only the native envelope. Never look for exit codes in command output. */
function terminalTask(
  row: JsonRecord,
  owner: string,
): { index: number; task: string; state: "RUNNING" | "DONE" | "ERROR" } | undefined {
  const body = stringField(row, "content") ?? "";
  if (row.type === "GENERIC" && row.status === "RUNNING") {
    const found = TASK_LAUNCH.exec(body);
    const index = numberField(row, "step_index");
    if (found && index !== undefined && found[1] === `${owner}/task-${index}`) {
      return { index, task: found[1], state: "RUNNING" } as const;
    }
  }
  if (row.type !== "SYSTEM_MESSAGE" || row.status !== "DONE") {
    return;
  }
  const end = TASK_NOTE.exec(body);
  if (!end?.[1]?.startsWith(`${owner}/task-`)) {
    return;
  }
  let selectedState: "DONE" | "ERROR";
  if (end[3] === "0") {
    selectedState = "DONE";
  } else {
    selectedState = "ERROR";
  }
  return { index: Number(end[2]), task: end[1], state: selectedState } as const;
}

function legacyTask(task: NonNullable<ReturnType<typeof terminalTask>>): Observation {
  let kind: "taskStarted" | "taskEnded";
  if (task.state === "RUNNING") {
    kind = "taskStarted";
  } else {
    kind = "taskEnded";
  }

  let outcome: "failed" | "completed";
  if (task.state === "DONE") {
    outcome = "completed";
  } else {
    outcome = "failed";
  }
  return {
    kind,
    task: task.task,
    call: task.task,
    id: task.task,
    category: "command",
    description: "Background command",
    ...(task.state !== "RUNNING" && { outcome }),
  };
}

export { legacyTask, terminalTask };
