import type { JsonRecord, SubagentStepEvent, ToolCard } from "./acp.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { taskNotificationFrame, taskProgressFrame, taskStartedFrame } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { clearSubagentBindings, resolveTrackedTaskId } from "./acp-subagent-bindings.service.ts";
import { abandonAwaitedStops, tellAwaitedStops } from "./acp-subagent-stop.service.ts";
import { subagentStepFramesOf } from "./acp-subagent-transcript.policy.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";
import {
  confirmedEnd,
  type ExternalTaskCompletion,
  type TaskEnd,
  type TaskOutcome,
} from "./acp-task-end.service.ts";
import { noteRow, recordStopOf } from "./acp-task-launch.service.ts";
import { lifecycleOfName, noteRowEnded, siblingRowOf } from "./acp-task-lifecycle.service.ts";
import { backgroundingOf } from "./acp-task-release.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";

/*
 * Tracked task lifecycle helpers for `acp-turn.service.ts`: registers, updates, backgrounds, stops, and
 * completes Desktop `local_agent` and `local_bash` tasks and their subagent transcript watchers.
 */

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
      tellAwaitedStops(state, toolCallId);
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
  noteRow(state, toolCallId, { rowId, isTask: false });
  state.deps.writeLine(
    taskStartedFrame(state.frameContext, { taskId: rowId, toolUseId: toolCallId, ...card.trackedTask }),
  );
  emitBackgroundTasksSnapshot(
    state,
    card.trackedTask.taskType === "local_agent" || card.trackedTask.isBackgrounded,
  );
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

/** The one line a row is told its end by: its terminal status, or, of an unreported end, that it no longer runs. */
function endFrameOf(
  state: DrawerState,
  named: { readonly taskId: string; readonly tracked: TrackedTaskMeta & { readonly rowId: string } },
  end: { readonly status: TaskEnd; readonly summary: string },
): JsonRecord {
  const { tracked } = named;
  const row = {
    taskId: tracked.rowId,
    toolUseId: named.taskId,
    taskType: tracked.taskType,
    isBackgrounded: tracked.isBackgrounded,
    summary: end.summary,
  };
  if (end.status === "unreported") {
    return taskProgressFrame(state.frameContext, { ...row, description: tracked.description });
  }
  return taskNotificationFrame(state.frameContext, { ...row, status: end.status });
}

/** Retires the row here and in the launch witness, whether or not Desktop needs a separate end frame. */
function retireTrackedTask(
  state: DrawerState,
  taskId: string,
  shouldRetire = true,
): (TrackedTaskMeta & { readonly rowId: string }) | undefined {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return undefined;
  }
  stopSubagentWatcher(state, taskId);
  abandonAwaitedStops(state, taskId);
  state.trackedTasks.delete(taskId);
  clearSubagentBindings(state, taskId, { shouldRetire });
  state.completedTools.add(taskId);
  noteRowEnded(state, taskId);
  state.deps.launchBindings?.noteRowEnded?.(tracked.rowId);
  return tracked;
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
  const end = confirmedEnd(state, taskId, completion);
  if (end === undefined) {
    // Desktop infers a foreground row stopped at result. Keep the command visible and its Stop live instead.
    const current = state.trackedTasks.get(taskId);
    if (current !== undefined && !current.isBackgrounded) {
      state.trackedTasks.set(taskId, { ...current, isBackgrounded: true });
      noteRow(state, taskId, { rowId: current.rowId, isTask: false });
    }
    // The result accepted is kept with the rows, so that a connection lost before the end still tells it.
    recordStopOf(state, taskId);
    emitBackgroundTasksSnapshot(state);
    return true;
  }
  const sibling = siblingRowOf(state, taskId);
  const tracked = retireTrackedTask(state, taskId, end.shouldRetire);
  if (tracked === undefined) {
    return false;
  }
  const { status } = end;
  let text = end.summary.trim();
  if (text.length === 0) {
    text = tracked.description;
  }
  state.deps.onTurnOutput?.({ kind: "task-end", task: tracked.rowId, outcome: status, summary: text });
  state.deps.writeLine(endFrameOf(state, { taskId, tracked }, { status, summary: text }));
  if (status === "unreported" || tracked.taskType === "local_agent" || tracked.isBackgrounded) {
    emitBackgroundTasksSnapshot(state);
  }
  // The call was stopped and seen to end: the task `agy` left of it has no result to wait for, and ends with it.
  if (
    tracked.isStopped === true &&
    sibling !== undefined &&
    sibling === lifecycleOfName(state, taskId)?.alias
  ) {
    completeTrackedTask(state, sibling, { status: "stopped", summary: "Stopped" });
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

/**
 * True while work `agy` released still runs. A command whose turn was interrupted from under it is listed, but is not
 * such work: nothing shows it still runs, so it never ends a later turn at its reply.
 */
function hasBackgroundTasks(state: DrawerState): boolean {
  for (const [name, tracked] of state.trackedTasks) {
    const isUnconfirmed = lifecycleOfName(state, name)?.phase === "unconfirmed";
    if (tracked.taskType === "local_agent" || (tracked.isBackgrounded && !isUnconfirmed)) {
      return true;
    }
  }
  return false;
}

function backgroundTrackedTasks(state: DrawerState, toolUseId: string | undefined): boolean {
  return backgroundingOf(state, { toolUseId }).isReleased;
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

/** The task outcome a tool status ends a task with. */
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

export type { ExternalTaskCompletion } from "./acp-task-end.service.ts";
export {
  backgroundTrackedTasks,
  closeSubagentWatchers,
  completeKilledSubagents,
  completeTrackedTask,
  emitTaskProgress,
  endFrameOf,
  hasBackgroundTasks,
  isTerminalToolStatus,
  retireTrackedTask,
  startTrackedToolTask,
  stopSubagentWatcher,
  taskStatusOf,
};
