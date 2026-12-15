import { taskProgressFrame } from "./acp-control-frames.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import {
  bindTranscriptSubagentConversationId,
  resolveTrackedTaskId,
} from "./acp-subagent-bindings.service.ts";
import { abandonAwaitedStops, awaitSubagentStop } from "./acp-subagent-stop.service.ts";
import type { DrawerState, SubagentStopWaiter } from "./acp-turn-drawer.types.ts";
import { type ExternalTaskRegistration, registerTrackedTask } from "./acp-turn-external-tasks.service.ts";
import {
  backgroundTrackedTasks,
  closeSubagentWatchers,
  completeTrackedTask,
  type ExternalTaskCompletion,
  hasBackgroundTasks,
} from "./acp-turn-tasks.service.ts";

/*
 * The turn drawer's tracked tasks as the session asks of them: Desktop's `stop_task` (what the named task is, and its
 * end as stopped once the session has stopped it, `acp-session-stop.service.ts`), backgrounding, tasks begun outside
 * a tool call, and closing the subagent watchers.
 */

/** What a Desktop `stop_task` names before choosing how to stop it. */
type StopTarget =
  | { readonly kind: "not_found" }
  | { readonly kind: "native_schedule"; readonly taskId: string }
  | { readonly kind: "subagent"; readonly taskId: string; readonly conversationId: string | undefined }
  | {
      readonly kind: "command";
      readonly taskId: string;
      readonly command: string | undefined;
    };

function stopTargetOf(state: DrawerState, rowId: string): StopTarget {
  const entry = [...state.trackedTasks].find(([, task]) => task.rowId === rowId);
  if (entry === undefined) {
    return { kind: "not_found" };
  }
  const [resolvedId, tracked] = entry;
  if (tracked.taskType === "local_agent") {
    let conversationId: string | undefined;
    for (const [conversation, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
      if (mappedTaskId === resolvedId && state.authoritativeSubagentTasks.has(resolvedId)) {
        conversationId = conversation;
      }
    }
    return { kind: "subagent", taskId: resolvedId, conversationId };
  }
  if (tracked.isNativeSchedule === true) {
    return { kind: "native_schedule", taskId: resolvedId };
  }
  return { kind: "command", taskId: resolvedId, command: tracked.command };
}

/**
 * Ends a task Desktop stopped, as a native session does: at once as stopped, or, when its tool result is still to
 * come from `agy`, as stopped once `agy` reports it, so the tool call keeps its result. The tool call a background
 * command began as, tracked apart from the task `agy` made of it, ends as stopped too. A stop made by a witnessed
 * launch names that call (`knownAs`). Command text is not evidence that a second drawer row belongs to it.
 */
function endStoppedTask(state: DrawerState, taskId: string, knownAs?: readonly string[]): void {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return;
  }
  const siblings = [...state.trackedTasks.entries()].filter(
    ([otherId]) =>
      otherId !== taskId &&
      state.unansweredToolUses.has(otherId) &&
      knownAs?.includes(launchNameOfTask(otherId) ?? ""),
  );
  const [sibling] = siblings;
  if (siblings.length === 1 && sibling !== undefined) {
    state.trackedTasks.set(sibling[0], { ...sibling[1], isStopped: true });
  }
  if (state.unansweredToolUses.has(taskId)) {
    state.trackedTasks.set(taskId, { ...tracked, isStopped: true });
    return;
  }
  completeTrackedTask(state, taskId, { status: "stopped", summary: "Stopped" });
}

function progressTrackedTask(state: DrawerState, taskIdOrConversationId: string, summary: string): boolean {
  const taskId = resolveTrackedTaskId(state, taskIdOrConversationId);
  const tracked = state.trackedTasks.get(taskId ?? "");
  if (taskId === undefined || tracked === undefined) {
    return false;
  }
  const text = summary.trim();
  if (text.length > 0) {
    state.deps.writeLine(
      taskProgressFrame(state.frameContext, {
        taskId: tracked.rowId,
        toolUseId: taskId,
        taskType: tracked.taskType,
        description: tracked.description,
        isBackgrounded: tracked.isBackgrounded,
        summary: text,
      }),
    );
  }
  return true;
}

/** What the session asks of the drawer's tracked tasks (`TurnDrawer`, `acp-turn.service.ts`). */
interface DrawerTaskMethods {
  /** What `stop_task` names; the session stops it and then completes it as stopped. */
  taskToStop(taskId: string): StopTarget;
  endStoppedTask(taskId: string, knownAs?: readonly string[]): void;
  /** Stops a subagent once its conversation is known, or gives the stop up when the task ends first. */
  stopSubagentWhenKnown(taskId: string, waiter: SubagentStopWaiter): void;
  backgroundTasks(toolUseId: string | undefined): boolean;
  registerExternalTask(task: ExternalTaskRegistration): void;
  /** Tentatively binds a subagent conversation written to the parent transcript to an unbound `local_agent`. */
  bindTranscriptSubagent(conversationId: string): void;
  /** True while a subagent or a backgrounded command the agent started is still running. */
  hasBackgroundWork(): boolean;
  progressExternalTask(taskId: string, summary: string): boolean;
  completeExternalTask(taskId: string, completion: ExternalTaskCompletion): boolean;
  close(): void;
}

function taskMethodsOf(state: DrawerState): DrawerTaskMethods {
  return {
    taskToStop: (taskId: string): StopTarget => stopTargetOf(state, taskId),
    endStoppedTask: (taskId: string, knownAs?: readonly string[]): void =>
      endStoppedTask(state, taskId, knownAs),
    stopSubagentWhenKnown: (taskId: string, waiter: SubagentStopWaiter): void =>
      awaitSubagentStop(state, taskId, waiter),
    backgroundTasks: (toolUseId: string | undefined): boolean => backgroundTrackedTasks(state, toolUseId),
    registerExternalTask: (task: ExternalTaskRegistration): void => registerTrackedTask(state, task),
    bindTranscriptSubagent: (conversationId: string): void =>
      bindTranscriptSubagentConversationId(state, conversationId),
    hasBackgroundWork: (): boolean => hasBackgroundTasks(state),
    progressExternalTask: (taskId: string, summary: string): boolean =>
      progressTrackedTask(state, taskId, summary),
    completeExternalTask: (taskId: string, completion: ExternalTaskCompletion): boolean =>
      completeTrackedTask(state, taskId, completion),
    close: (): void => closeSubagentWatchers(state),
  };
}

/**
 * Nothing looks for the subagent's conversation any more: a stop waiting for it is given up, and one asked later is
 * answered as not made. The subagent is not ended: that the search found nothing says nothing of whether it still
 * runs, and its watcher stays so that a name `agy` gives it later is followed and can be stopped. Only what `agy`
 * says of the task, or Desktop's stop of a named one, ends it.
 */
function subagentDiscoveryTimedOut(state: DrawerState, taskId: string): void {
  if (!state.trackedTasks.has(taskId)) {
    return;
  }
  state.unfoundSubagents.add(taskId);
  abandonAwaitedStops(state, taskId);
}

export type { DrawerTaskMethods, StopTarget };
export { subagentDiscoveryTimedOut, taskMethodsOf };
