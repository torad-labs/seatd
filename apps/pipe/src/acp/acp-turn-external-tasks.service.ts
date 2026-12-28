import { taskStartedFrame } from "./acp-control-frames.policy.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";
import type { TrackedTaskKind } from "./acp-task.types.ts";
import { noteRow } from "./acp-task-launch.service.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import { linkExternalTask } from "./acp-task-link.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";

/*
 * Tasks begun outside a ToolCard (a backgrounded `run_command`, an agy schedule): what they are, and the
 * `taskStartedFrame` Desktop sees. Each is tied to the invocation it is of (`acp-task-lifecycle.service.ts`), whose
 * card names it, so Desktop shows the person's words, not "Background command". What a task is comes from that
 * invocation's call, never from how `agy` describes the task: a command described as a timer is still a command.
 */

/** A task started or backgrounded outside its own ToolCard; the card it came from, when one, names the task. */
interface ExternalTaskRegistration {
  readonly taskId: string;
  /** A schedule owned by the launcher keeps its row when the connection changes. */
  readonly rowId?: string;
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  readonly isBackgrounded: boolean;
  readonly command?: string | undefined;
  /** The ToolCard's task whose human description and command this task inherits, when one started it. */
  readonly originToolUseId?: string | undefined;
  /**
   * The task's name came in the origin call's own result. Such a task is shown only when the name may be that
   * call's: any tool's output can hold the words `agy` answers a backgrounded command with.
   */
  readonly isOwnResult?: boolean | undefined;
}

/** The card a backgrounded command came from; its description and command survive the card's own end. */
function originOf(
  state: DrawerState,
  originToolUseId: string | undefined,
): { readonly description: string; readonly command: string | undefined } | undefined {
  if (originToolUseId === undefined) {
    return undefined;
  }
  const tracked = state.trackedTasks.get(originToolUseId);
  if (tracked === undefined) {
    return undefined;
  }
  return { description: tracked.description.trim(), command: tracked.command };
}

/** What the task's row shows: the words of the card it came from when it has one, else `agy`'s own for the task. */
function taskTextOf(
  state: DrawerState,
  task: ExternalTaskRegistration,
  record: TaskLifecycle,
): { readonly description: string; readonly command: string | undefined } {
  let origin: ReturnType<typeof originOf>;
  if (record.hasCall) {
    origin = originOf(state, record.faceId);
  }
  let description = task.description.trim();
  if (origin !== undefined && origin.description.length > 0) {
    ({ description } = origin);
  }
  if (description.length === 0) {
    description = "Background command";
  }
  let command = origin?.command;
  if ((task.command?.trim() ?? "").length > 0) {
    ({ command } = task);
  }
  return { description, command };
}

/** What the row of a schedule `agy` keeps says before its own words: it is none of the session's own. */
const NATIVE_SCHEDULE_LABEL = "agy schedule";

function registerTrackedTask(state: DrawerState, task: ExternalTaskRegistration): void {
  const isKnown = state.trackedTasks.has(task.taskId) || state.completedTools.has(task.taskId);
  if (isKnown && task.isOwnResult !== true) {
    return;
  }
  const record = linkExternalTask(state, {
    name: task.taskId,
    origin: task.originToolUseId,
    isOwnResult: task.isOwnResult === true,
    isOwnedSchedule: task.rowId !== undefined,
    isScheduleWorded: isScheduleDescription(task.description),
  });
  // The name the task is known by here: `agy`'s, or one of the call's own beside another call's (`acp-task-link`).
  const name = record?.alias ?? task.taskId;
  if (record === undefined || state.trackedTasks.has(name) || state.completedTools.has(name)) {
    return;
  }
  const text = taskTextOf(state, task, record);
  // A schedule is a task of a `schedule` call: the call says so. A description says so only of a task no call or
  // launch is known for (`acp-task-link.service.ts`).
  const isNativeSchedule = record.owner === "native_schedule";
  let { description } = text;
  let finalCommand = text.command;
  if (isNativeSchedule) {
    description = `${NATIVE_SCHEDULE_LABEL}: ${description}`;
    finalCommand = undefined;
  }
  // Both a command and a workflow run are named in the same words, and the call says which the task is.
  let { taskType } = task;
  if (record.kind === "workflow") {
    taskType = "local_workflow";
  }
  const rowId = task.rowId ?? state.deps.newTaskRowId?.() ?? name;
  state.trackedTasks.set(name, {
    rowId,
    taskType,
    description,
    subagentType: undefined,
    isBackgrounded: task.isBackgrounded,
    command: finalCommand,
    isNativeSchedule,
    scheduleKind: record.scheduleKind,
  });
  noteRow(state, name, { rowId, isTask: true });
  // The row keeps the task's name here. For a command left running, the call Desktop drew it from goes beside the
  // name, and the client's translator chooses which of the two the client's row is under.
  let ofCall: string | undefined;
  if (record.hasCall && record.kind === "command") {
    ofCall = record.faceId;
  }
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, {
      taskId: rowId,
      toolUseId: name,
      ofCall,
      taskType,
      description,
      subagentType: undefined,
      isBackgrounded: task.isBackgrounded,
    }),
  );
  if (taskType === "local_agent" || task.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
  if (name !== task.taskId) {
    state.onOwnedBeside?.(name, record);
  }
}

export type { ExternalTaskRegistration };
export { registerTrackedTask };
