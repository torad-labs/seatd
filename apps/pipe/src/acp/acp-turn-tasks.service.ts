import type { JsonRecord, SubagentStepEvent, ToolCard } from "./acp.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { taskNotificationFrame, taskProgressFrame, taskStartedFrame } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";
import { clearSubagentBindings, resolveTrackedTaskId } from "./acp-subagent-bindings.service.ts";
import { abandonAwaitedStops } from "./acp-subagent-stop.service.ts";
import { subagentStepFramesOf } from "./acp-subagent-transcript.policy.ts";
import type { TrackedTaskKind } from "./acp-task.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";

/*
 * Tracked task lifecycle helpers for `acp-turn.service.ts`: registers, updates, backgrounds, stops, and
 * completes Desktop `local_agent` and `local_bash` tasks and their subagent transcript watchers.
 */

type TaskOutcome = "completed" | "failed" | "stopped";
interface ExternalTaskRegistration {
  readonly taskId: string;
  /** A schedule owned by the launcher keeps its row when the ACP connection changes. */
  readonly rowId?: string;
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  readonly isBackgrounded: boolean;
  readonly command?: string | undefined;
}

function emitSubagentStep(state: DrawerState, taskId: string, step: SubagentStepEvent): void {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return;
  }
  const frames = subagentStepFramesOf(state.frameContext, {
    taskId: tracked.rowId,
    toolUseId: taskId,
    description: tracked.description,
    isBackgrounded: tracked.isBackgrounded,
    model: state.currentModel,
    step,
  });
  for (const frame of frames) {
    state.deps.writeLine(frame);
  }
}

function startSubagentWatch(state: DrawerState, toolCallId: string, card: ToolCard): void {
  if (card.trackedTask?.taskType !== "local_agent" || state.deps.subagentWatch === undefined) {
    return;
  }
  const claimed = state.subagentTaskByConversationId;
  const onConversationId = (conversationId: string): void => {
    const canClaim =
      conversationId.length > 0 &&
      state.trackedTasks.has(toolCallId) &&
      !state.authoritativeSubagentTasks.has(toolCallId) &&
      !claimed.has(conversationId);
    if (canClaim) {
      claimed.set(conversationId, toolCallId);
      abandonAwaitedStops(state, toolCallId);
    }
  };
  state.subagentWatchers.set(
    toolCallId,
    state.deps.subagentWatch.watch({
      taskId: toolCallId,
      prompt: stringField(card.input, "prompt") ?? "",
      parentSessionId: state.deps.parentSessionId,
      canHoldUnseenSiblings: state.deps.isResumedConversation === true,
      mcpServerNames: (): readonly string[] => state.mcpServerNames,
      isConversationClaimed: (id: string): boolean => claimed.has(id),
      onConversationId,
      onDiscoveryTimeout: (): void => state.onSubagentDiscoveryTimeout(toolCallId),
      onStep: (step: SubagentStepEvent): void => emitSubagentStep(state, toolCallId, step),
    }),
  );
}

function startTrackedToolTask(state: DrawerState, toolCallId: string, card: ToolCard): void {
  if (card.subagentKillTarget !== undefined) {
    state.pendingSubagentKills.set(toolCallId, card.subagentKillTarget);
  }
  if (card.trackedTask === undefined) {
    return;
  }
  const rowId = state.deps.newTaskRowId?.() ?? toolCallId;
  state.trackedTasks.set(toolCallId, { ...card.trackedTask, rowId });
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, { taskId: rowId, toolUseId: toolCallId, ...card.trackedTask }),
  );
  if (card.trackedTask.taskType === "local_agent" || card.trackedTask.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
  startSubagentWatch(state, toolCallId, card);
}

function stopSubagentWatcher(state: DrawerState, taskId: string): void {
  const watcher = state.subagentWatchers.get(taskId);
  if (watcher !== undefined) {
    watcher.stop();
    state.subagentWatchers.delete(taskId);
  }
}

function emitTaskProgress(state: DrawerState, toolCallId: string, update: JsonRecord): void {
  const tracked = state.trackedTasks.get(toolCallId);
  if (tracked === undefined) {
    return;
  }
  let text = toolResultTextOf(update).trim();
  if (text.length === 0) {
    text = stringField(update, "title")?.trim() ?? "";
  }
  if (text.length > 0) {
    state.deps.writeLine(
      taskProgressFrame(state.frameContext, {
        taskId: tracked.rowId,
        toolUseId: toolCallId,
        taskType: tracked.taskType,
        description: tracked.description,
        isBackgrounded: tracked.isBackgrounded,
        summary: text,
      }),
    );
  }
}

function registerTrackedTask(state: DrawerState, task: ExternalTaskRegistration): void {
  if (state.trackedTasks.has(task.taskId) || state.completedTools.has(task.taskId)) {
    return;
  }
  const isNativeSchedule = isScheduleDescription(task.description);
  let { command } = task;
  if (isNativeSchedule) {
    command = undefined;
  }
  const rowId = task.rowId ?? state.deps.newTaskRowId?.() ?? task.taskId;
  state.trackedTasks.set(task.taskId, {
    rowId,
    taskType: task.taskType,
    description: task.description,
    subagentType: undefined,
    isBackgrounded: task.isBackgrounded,
    command,
    isNativeSchedule,
  });
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, {
      taskId: rowId,
      toolUseId: task.taskId,
      taskType: task.taskType,
      description: task.description,
      subagentType: undefined,
      isBackgrounded: task.isBackgrounded,
    }),
  );
  if (task.taskType === "local_agent" || task.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
}

interface ExternalTaskCompletion {
  readonly status: TaskOutcome;
  readonly summary: string;
  readonly shouldRetire?: boolean | undefined;
}

function completeTrackedTask(
  state: DrawerState,
  taskIdOrConversationId: string,
  completion: ExternalTaskCompletion,
): boolean {
  const taskId = resolveTrackedTaskId(state, taskIdOrConversationId);
  if (taskId === undefined) {
    return false;
  }
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return false;
  }
  stopSubagentWatcher(state, taskId);
  abandonAwaitedStops(state, taskId);
  state.trackedTasks.delete(taskId);
  let { status } = completion;
  if (tracked.isStopped === true) {
    status = "stopped";
  }
  clearSubagentBindings(state, taskId, { shouldRetire: completion.shouldRetire ?? true });
  state.completedTools.add(taskId);
  let text = completion.summary.trim();
  if (text.length === 0) {
    text = tracked.description;
  }
  state.deps.writeLine(
    taskNotificationFrame(state.frameContext, {
      taskId: tracked.rowId,
      toolUseId: taskId,
      taskType: tracked.taskType,
      isBackgrounded: tracked.isBackgrounded,
      status,
      summary: text,
    }),
  );
  if (tracked.taskType === "local_agent" || tracked.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
  return true;
}

/** Completes tracked `local_agent` tasks killed via `manage_subagents` (`agy` emits no `[Message]` for kills). */
function completeKilledSubagents(state: DrawerState, toolCallId: string, status: string): void {
  const target = state.pendingSubagentKills.get(toolCallId);
  state.pendingSubagentKills.delete(toolCallId);
  if (target === undefined || status !== "completed") {
    return;
  }
  if (target === "all") {
    for (const [taskId, tracked] of [...state.trackedTasks.entries()]) {
      if (tracked.taskType === "local_agent") {
        completeTrackedTask(state, taskId, { status: "stopped", summary: "Stopped" });
      }
    }
    return;
  }
  for (const conversationId of target) {
    const taskId = resolveTrackedTaskId(state, conversationId);
    if (taskId !== undefined && state.trackedTasks.get(taskId)?.taskType === "local_agent") {
      completeTrackedTask(state, taskId, { status: "stopped", summary: "Stopped" });
    }
  }
}

function hasBackgroundTasks(state: DrawerState): boolean {
  for (const tracked of state.trackedTasks.values()) {
    if (tracked.taskType === "local_agent" || tracked.isBackgrounded) {
      return true;
    }
  }
  return false;
}

function backgroundTrackedTasks(state: DrawerState, toolUseId: string | undefined): boolean {
  if (toolUseId !== undefined) {
    const tracked = state.trackedTasks.get(toolUseId);
    if (tracked === undefined) {
      return false;
    }
    state.trackedTasks.set(toolUseId, { ...tracked, isBackgrounded: true });
    emitBackgroundTasksSnapshot(state);
    return true;
  }
  for (const [taskId, tracked] of state.trackedTasks.entries()) {
    state.trackedTasks.set(taskId, { ...tracked, isBackgrounded: true });
  }
  emitBackgroundTasksSnapshot(state);
  return state.trackedTasks.size > 0;
}

/** Stops every subagent transcript watcher and forgets what each was bound to. */
function closeSubagentWatchers(state: DrawerState): void {
  for (const watcher of state.subagentWatchers.values()) {
    watcher.stop();
  }
  state.subagentWatchers.clear();
  for (const taskId of [...state.pendingSubagentStops.keys()]) {
    abandonAwaitedStops(state, taskId);
  }
  state.subagentTaskByConversationId.clear();
  state.authoritativeSubagentTasks.clear();
  state.unfoundSubagents.clear();
  state.pendingSubagentKills.clear();
}

/** The task outcome an ACP tool status ends a task with. */
function taskStatusOf(status: string): TaskOutcome {
  if (status === "completed") {
    return "completed";
  }
  if (status === "cancelled") {
    return "stopped";
  }
  return "failed";
}

function isTerminalToolStatus(status: string | undefined): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export type { ExternalTaskCompletion, ExternalTaskRegistration, TaskOutcome };
export {
  backgroundTrackedTasks,
  closeSubagentWatchers,
  completeKilledSubagents,
  completeTrackedTask,
  emitTaskProgress,
  hasBackgroundTasks,
  isTerminalToolStatus,
  registerTrackedTask,
  startTrackedToolTask,
  stopSubagentWatcher,
  taskStatusOf,
};
