import type { TrackedTaskKind } from "../acp/acp-task.types.ts";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

interface DesktopTaskRecord {
  readonly taskId: string;
  /** Scoped action target when the program supplies its own display row. */
  readonly target?: string;
  readonly toolUseId: string;
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  readonly owner: string;
  readonly parent: string;
  readonly stop?: string | undefined;
}

function taskTypeFor(kind: string): TrackedTaskKind {
  if (kind === "subagent") {
    return "local_agent";
  }
  if (kind === "workflow") {
    return "local_workflow";
  }
  return "local_bash";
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

export type { DesktopTaskRecord };
export { backgroundTasksChangedFrame, taskTypeFor };
