import { taskStartedFrame } from "./acp-control-frames.policy.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";
import type { TrackedTaskKind } from "./acp-task.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";

/*
 * Tasks begun outside a ToolCard (a backgrounded `run_command`, an agy schedule): what they are, and the
 * `taskStartedFrame` Desktop sees. The card they came from names them, so Desktop shows the person's words,
 * not "Background command".
 */

/** A task started or backgrounded outside its own ToolCard; the card it came from, when one, names the task. */
interface ExternalTaskRegistration {
  readonly taskId: string;
  /** A schedule owned by the launcher keeps its row when the ACP connection changes. */
  readonly rowId?: string;
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  readonly isBackgrounded: boolean;
  readonly command?: string | undefined;
  /** The ToolCard's task whose human description and command this task inherits, when one started it. */
  readonly originToolUseId?: string | undefined;
}

/** The card a backgrounded command came from; its description and command survive the card's own end. */
function originOf(
  state: DrawerState,
  originToolUseId: string | undefined,
):
  | { readonly description: string; readonly command: string | undefined; readonly isNativeSchedule: boolean }
  | undefined {
  if (originToolUseId === undefined) {
    return undefined;
  }
  const tracked = state.trackedTasks.get(originToolUseId);
  if (tracked === undefined) {
    return undefined;
  }
  return {
    description: tracked.description.trim(),
    command: tracked.command,
    isNativeSchedule: tracked.isNativeSchedule === true,
  };
}

function registerTrackedTask(state: DrawerState, task: ExternalTaskRegistration): void {
  if (state.trackedTasks.has(task.taskId) || state.completedTools.has(task.taskId)) {
    return;
  }
  const origin = originOf(state, task.originToolUseId);
  let description = task.description.trim();
  let originCommand: string | undefined;
  if (origin !== undefined) {
    const { description: inherited, command } = origin;
    if (inherited.length > 0) {
      description = inherited;
    }
    originCommand = command;
  }
  if (description.length === 0) {
    description = "Background command";
  }
  const { command: rawCommand } = task;
  const taskCommand = rawCommand?.trim();
  let command = originCommand;
  if (taskCommand !== undefined && taskCommand.length > 0) {
    command = rawCommand;
  }
  // A schedule is what the backgrounding text says it is, or the origin card's own kind; a card's words never flip it.
  const isNativeSchedule =
    isScheduleDescription(task.description.trim()) || origin?.isNativeSchedule === true;
  let finalCommand = command;
  if (isNativeSchedule) {
    finalCommand = undefined;
  }
  const rowId = task.rowId ?? state.deps.newTaskRowId?.() ?? task.taskId;
  state.trackedTasks.set(task.taskId, {
    rowId,
    taskType: task.taskType,
    description,
    subagentType: undefined,
    isBackgrounded: task.isBackgrounded,
    command: finalCommand,
    isNativeSchedule,
  });
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, {
      taskId: rowId,
      toolUseId: task.taskId,
      taskType: task.taskType,
      description,
      subagentType: undefined,
      isBackgrounded: task.isBackgrounded,
    }),
  );
  if (task.taskType === "local_agent" || task.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
}

export type { ExternalTaskRegistration };
export { registerTrackedTask };
