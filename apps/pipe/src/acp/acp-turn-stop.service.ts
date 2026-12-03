import { taskProgressFrame } from "./acp-control-frames.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import { abandonAwaitedStops, awaitSubagentStop } from "./acp-subagent-stop.service.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";
import type { DrawerState, SubagentStopWaiter } from "./acp-turn-drawer.types.ts";
import {
  backgroundTrackedTasks,
  closeSubagentWatchers,
  completeTrackedTask,
  type ExternalTaskCompletion,
  type ExternalTaskRegistration,
  hasBackgroundTasks,
  hasBoundSubagentConversation,
  registerTrackedTask,
  resolveTrackedTaskId,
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

function stopTargetOf(state: DrawerState, taskId: string): StopTarget {
  const resolvedId = resolveTrackedTaskId(state, taskId);
  const tracked = state.trackedTasks.get(resolvedId ?? "");
  if (resolvedId === undefined || tracked === undefined) {
    return { kind: "not_found" };
  }
  if (tracked.taskType === "local_agent") {
    let conversationId: string | undefined;
    for (const [conversation, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
      if (mappedTaskId === resolvedId) {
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
 * launch names that call (`knownAs`). Any other stop is made only when one shell alone runs the command
 * (`acp-command-stop.policy.ts`), so the one call still open with that command is the call whose shell was stopped;
 * with more than one open, none is marked, and each ends as `agy` reports it.
 */
function endStoppedTask(state: DrawerState, taskId: string, knownAs?: readonly string[]): void {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return;
  }
  const isSameLaunch = (otherId: string, other: TrackedTaskMeta): boolean => {
    if (knownAs !== undefined) {
      return knownAs.includes(launchNameOfTask(otherId) ?? "");
    }
    return tracked.command !== undefined && other.command === tracked.command;
  };
  const siblings = [...state.trackedTasks.entries()].filter(
    ([otherId, other]) =>
      otherId !== taskId && state.unansweredToolUses.has(otherId) && isSameLaunch(otherId, other),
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
        taskId,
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
    hasBackgroundWork: (): boolean => hasBackgroundTasks(state),
    progressExternalTask: (taskId: string, summary: string): boolean =>
      progressTrackedTask(state, taskId, summary),
    completeExternalTask: (taskId: string, completion: ExternalTaskCompletion): boolean =>
      completeTrackedTask(state, taskId, completion),
    close: (): void => closeSubagentWatchers(state),
  };
}

/**
 * Nothing looks for the subagent's conversation any more: a stop waiting for it is given up, and a subagent whose
 * spawn `agy` already answered, never found, is taken as finished.
 */
function subagentDiscoveryTimedOut(state: DrawerState, taskId: string): void {
  state.subagentWatchers.delete(taskId);
  abandonAwaitedStops(state, taskId);
  if (state.settledToolUses.has(taskId) && !hasBoundSubagentConversation(state, taskId)) {
    completeTrackedTask(state, taskId, { status: "completed", summary: "Subagent finished" });
  }
}

export type { DrawerTaskMethods, StopTarget };
export { subagentDiscoveryTimedOut, taskMethodsOf };
