import type { JsonRecord, SubagentStepEvent, ToolCard } from "./acp.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { taskNotificationFrame, taskProgressFrame, taskStartedFrame } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";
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
  readonly taskType: TrackedTaskKind;
  readonly description: string;
  readonly isBackgrounded: boolean;
  readonly command?: string | undefined;
}

function clearSubagentBindings(state: DrawerState, taskId: string): void {
  state.authoritativeSubagentTasks.delete(taskId);
  for (const [conversationId, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId) {
      state.subagentTaskByConversationId.delete(conversationId);
    }
  }
}

function hasBoundSubagentConversation(state: DrawerState, taskId: string): boolean {
  for (const mappedTaskId of state.subagentTaskByConversationId.values()) {
    if (mappedTaskId === taskId) {
      return true;
    }
  }
  return false;
}

function bindSubagentConversationId(state: DrawerState, taskId: string, conversationId: string): void {
  if (conversationId.length === 0 || !state.trackedTasks.has(taskId)) {
    return;
  }
  clearSubagentBindings(state, taskId);
  state.authoritativeSubagentTasks.add(taskId);
  state.subagentTaskByConversationId.set(conversationId, taskId);
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
}

function resolveTrackedTaskId(state: DrawerState, taskIdOrConversationId: string): string | undefined {
  if (state.trackedTasks.has(taskIdOrConversationId)) {
    return taskIdOrConversationId;
  }
  return state.subagentTaskByConversationId.get(taskIdOrConversationId);
}

function emitSubagentStep(state: DrawerState, taskId: string, step: SubagentStepEvent): void {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return;
  }
  const frames = subagentStepFramesOf(state.frameContext, {
    taskId,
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
    }
  };
  state.subagentWatchers.set(
    toolCallId,
    state.deps.subagentWatch.watch({
      taskId: toolCallId,
      prompt: stringField(card.input, "prompt") ?? "",
      parentSessionId: state.deps.parentSessionId,
      mcpServerNames: (): readonly string[] => state.mcpServerNames,
      isConversationClaimed: (id: string): boolean => claimed.has(id),
      onConversationId,
      onDiscoveryTimeout: (): void => state.onSubagentDiscoveryTimeout(toolCallId),
      onStep: (step: SubagentStepEvent): void => emitSubagentStep(state, toolCallId, step),
    }),
  );
}

function startTrackedToolTask(state: DrawerState, toolCallId: string, card: ToolCard): void {
  if (card.trackedTask === undefined) {
    return;
  }
  state.trackedTasks.set(toolCallId, card.trackedTask);
  state.deps.writeLine(taskStartedFrame(state.frameContext, { taskId: toolCallId, ...card.trackedTask }));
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
        taskId: toolCallId,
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
  state.trackedTasks.set(task.taskId, {
    taskType: task.taskType,
    description: task.description,
    subagentType: undefined,
    isBackgrounded: task.isBackgrounded,
    command,
    isNativeSchedule,
  });
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, {
      taskId: task.taskId,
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
  state.trackedTasks.delete(taskId);
  let { status } = completion;
  if (tracked.isStopped === true) {
    status = "stopped";
  }
  clearSubagentBindings(state, taskId);
  state.completedTools.add(taskId);
  let text = completion.summary.trim();
  if (text.length === 0) {
    text = tracked.description;
  }
  state.deps.writeLine(
    taskNotificationFrame(state.frameContext, {
      taskId,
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

const CANCELLED_TASK_RESULT = /(?:^|\n)Task "(?<taskId>[^"\r\n]+)" cancell?ed\.$/u;

/** A successful native kill can report cancellation only on its tool result, without a task wakeup. */
function completeNativeScheduleCancellation(state: DrawerState, text: string): void {
  const taskId = CANCELLED_TASK_RESULT.exec(text.trimEnd())?.groups?.taskId;
  if (taskId !== undefined && state.trackedTasks.get(taskId)?.isNativeSchedule === true) {
    completeTrackedTask(state, taskId, { status: "stopped", summary: text });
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
  state.subagentTaskByConversationId.clear();
  state.authoritativeSubagentTasks.clear();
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
  bindSubagentConversationId,
  closeSubagentWatchers,
  completeNativeScheduleCancellation,
  completeTrackedTask,
  emitTaskProgress,
  hasBackgroundTasks,
  hasBoundSubagentConversation,
  isTerminalToolStatus,
  registerTrackedTask,
  resolveTrackedTaskId,
  startTrackedToolTask,
  stopSubagentWatcher,
  taskStatusOf,
};
