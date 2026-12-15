import { taskProgressFrame } from "./acp-control-frames.policy.ts";
import {
  bindTranscriptSubagentConversationId,
  resolveTrackedTaskId,
} from "./acp-subagent-bindings.service.ts";
import {
  cancelSubagent,
  completeReportedTask,
  isStopUnconfirmed,
  type SubagentCancelled,
  type SubagentCancelRequest,
} from "./acp-subagent-cancel.service.ts";
import type { SubagentAcknowledgement } from "./acp-subagent-join.policy.ts";
import {
  abandonAwaitedStops,
  awaitSubagentStop,
  closeEndWatches,
  whenTaskEnds,
} from "./acp-subagent-stop.service.ts";
import { type LaunchBinding, launchOf } from "./acp-task-launch.service.ts";
import { lifecycleOfRow, siblingRowOf } from "./acp-task-lifecycle.service.ts";
import type { DrawerState, SubagentStopWaiter } from "./acp-turn-drawer.types.ts";
import { type ExternalTaskRegistration, registerTrackedTask } from "./acp-turn-external-tasks.service.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";
import {
  backgroundTrackedTasks,
  closeSubagentWatchers,
  completeTrackedTask,
  type ExternalTaskCompletion,
  hasBackgroundTasks,
} from "./acp-turn-tasks.service.ts";

/*
 * The turn drawer's tracked tasks as the session asks of them: Desktop's `stop_task` (what the named task is, the
 * mark of a stop not yet seen to take effect, its end as stopped once the session saw it stopped, the stop made of a
 * subagent, whose end only `agy` can confirm, and the rows listed again after a stop that ended nothing,
 * `acp-session-stop.service.ts`), backgrounding, tasks begun outside a tool call, and closing the subagent watchers.
 *
 * Once a stop is made of a subagent, only ACP ends its row, and no report read from the parent's transcript does
 * (`acp-subagent-cancel.service.ts`).
 */

/** What a Desktop `stop_task` names before choosing how to stop it. */
type StopTarget =
  | { readonly kind: "not_found" }
  | { readonly kind: "native_schedule"; readonly taskId: string }
  | { readonly kind: "subagent"; readonly taskId: string; readonly conversationId: string | undefined }
  | {
      readonly kind: "command";
      readonly taskId: string;
      /**
       * The launch the row's invocation is bound to (`acp-task-launch.service.ts`). Both rows of one invocation give
       * the same one, and it is never found by the id Desktop knows either row by.
       */
      readonly launch: LaunchBinding;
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
  const launch = launchOf(state, lifecycleOfRow(state, rowId));
  return { kind: "command", taskId: resolvedId, launch, command: tracked.command };
}

/**
 * Marks the invocation with what a Desktop stop did to it: the row Desktop named and the invocation's other row
 * (`siblingRowOf`), its call's for its task and its task's for its call. Only the invocation's own record ties two
 * rows; a command line, a title or a name that looks alike never does.
 */
function markStop(
  state: DrawerState,
  taskId: string,
  mark:
    | { readonly isStopped: true }
    | { readonly isStopPending: true }
    | { readonly isStopped: false; readonly isStopPending: true },
): void {
  for (const id of [taskId, siblingRowOf(state, taskId)]) {
    const tracked = state.trackedTasks.get(id ?? "");
    if (id !== undefined && tracked !== undefined) {
      state.trackedTasks.set(id, { ...tracked, ...mark });
    }
  }
}

/**
 * A Desktop stop signalled the task's command, and the command was not seen to end. The task stays as it is: still
 * running, as far as anything shows. Its end, when `agy` or the stop's own watch reports it, is that stop unless `agy`
 * says the command succeeded, which is then what it did (`completeTrackedTask`).
 */
function noteStopPending(state: DrawerState, taskId: string): void {
  markStop(state, taskId, { isStopPending: true });
}

/**
 * Ends a task Desktop stopped, once its command was seen to have ended, as a native session does. Every row of the
 * invocation ends as stopped: at once, or, for a row whose tool result is still to come from `agy`, once `agy`
 * reports it, so the tool call keeps its result.
 */
function endStoppedTask(state: DrawerState, taskId: string): void {
  if (!state.trackedTasks.has(taskId)) {
    return;
  }
  markStop(state, taskId, { isStopped: true });
  for (const id of [taskId, siblingRowOf(state, taskId)]) {
    if (id !== undefined && !state.unansweredToolUses.has(id)) {
      completeTrackedTask(state, id, { status: "stopped", summary: "Stopped" });
    }
  }
}

/**
 * A Desktop stop was made on a task whose end only `agy` can confirm (a subagent's cancel was sent). The end ACP
 * confirms next is that stop, whatever `agy` calls it, as the exit of a signalled command is; `true` once the row has
 * ended, `false` when the drawer closes first. Nothing waits for a task with no row: it ended before the stop was
 * made.
 */
function awaitStopEnd(state: DrawerState, taskId: string): Promise<boolean> | undefined {
  if (!state.trackedTasks.has(taskId)) {
    return undefined;
  }
  markStop(state, taskId, { isStopped: true });
  return whenTaskEnds(state, taskId);
}

/**
 * The stop made on the task was not confirmed while it waited: the task still runs, as far as anything shows. From
 * here it is a stop not seen to take effect (`noteStopPending`), so a success `agy` reports later is the task's own.
 */
function noteStopUnconfirmed(state: DrawerState, taskId: string): void {
  markStop(state, taskId, { isStopped: false, isStopPending: true });
}

/** The drawers that have closed: what becomes of their rows is the close's to say. */
const closedDrawers = new WeakSet<DrawerState>();

function isDrawerClosed(state: DrawerState): boolean {
  return closedDrawers.has(state);
}

/**
 * Lists the running rows again after a stop that ended nothing, so Desktop takes back its guess that the row
 * stopped. A drawer that is closing lists nothing: a stop given up because of the close must not show its rows anew.
 */
function relistBackgroundTasks(state: DrawerState): void {
  if (!isDrawerClosed(state)) {
    emitBackgroundTasksSnapshot(state);
  }
}

function closeTasks(state: DrawerState): void {
  closedDrawers.add(state);
  closeSubagentWatchers(state);
  closeEndWatches(state);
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
  /** What `stop_task` names; the session stops it, and completes it as stopped once its end was seen. */
  taskToStop(taskId: string): StopTarget;
  /** The task's command was signalled and not seen to end: it stays running until an end is reported. */
  noteStopPending(taskId: string): void;
  endStoppedTask(taskId: string): void;
  /** A stop was made whose end `agy` tells: the wait for the row's end, or nothing when it has no row. */
  awaitStopEnd(taskId: string): Promise<boolean> | undefined;
  /** The made stop's wait ran out with no end told: the task stays running until an end is reported. */
  noteStopUnconfirmed(taskId: string): void;
  /**
   * Makes a stop of a subagent: sends its cancel and waits for ACP to confirm the subagent's end, within one
   * deadline that bounds both. Success is `stopped` alone.
   */
  cancelSubagent(taskId: string, cancel: SubagentCancelRequest): Promise<SubagentCancelled>;
  /** Whether a stop was made of the subagent this name is bound to and ACP has not confirmed its end. */
  isStopUnconfirmed(name: string): boolean;
  /**
   * Lists the running rows to Desktop again. Desktop guesses a row stopped the moment its Stop is pressed, and takes
   * the guess back only when it is told the row still runs.
   */
  relistBackgroundTasks(): void;
  /** Stops a subagent once its conversation is known, or gives the stop up when the task ends first. */
  stopSubagentWhenKnown(taskId: string, waiter: SubagentStopWaiter): void;
  backgroundTasks(toolUseId: string | undefined): boolean;
  registerExternalTask(task: ExternalTaskRegistration): void;
  /**
   * Takes a subagent conversation `agy` acknowledged in the parent's transcript, with where it was read. It becomes
   * a row's only on the whole key of that join, and never one a stop may cancel on.
   */
  bindTranscriptSubagent(acknowledgement: SubagentAcknowledgement): void;
  /** True while a subagent or a backgrounded command the agent started is still running. */
  hasBackgroundWork(): boolean;
  progressExternalTask(taskId: string, summary: string): boolean;
  /**
   * Ends a task on what `agy`'s transcript says of it, or on the session's own word for a schedule it runs. Never a
   * subagent a stop was made of: only ACP ends that row.
   */
  completeExternalTask(taskId: string, completion: ExternalTaskCompletion): boolean;
  close(): void;
}

function taskMethodsOf(state: DrawerState): DrawerTaskMethods {
  return {
    taskToStop: (taskId: string): StopTarget => stopTargetOf(state, taskId),
    noteStopPending: (taskId: string): void => noteStopPending(state, taskId),
    endStoppedTask: (taskId: string): void => endStoppedTask(state, taskId),
    awaitStopEnd: (taskId: string): Promise<boolean> | undefined => awaitStopEnd(state, taskId),
    noteStopUnconfirmed: (taskId: string): void => noteStopUnconfirmed(state, taskId),
    cancelSubagent: (taskId: string, cancel: SubagentCancelRequest): Promise<SubagentCancelled> =>
      cancelSubagent(state, taskId, {
        send: (): Promise<boolean> | undefined => cancel.send(),
        withinMs: cancel.withinMs,
        noteDelivered: (): void => markStop(state, taskId, { isStopped: true }),
        noteUnconfirmed: (): void => noteStopUnconfirmed(state, taskId),
      }),
    isStopUnconfirmed: (name: string): boolean => isStopUnconfirmed(state, name),
    relistBackgroundTasks: (): void => relistBackgroundTasks(state),
    stopSubagentWhenKnown: (taskId: string, waiter: SubagentStopWaiter): void =>
      awaitSubagentStop(state, taskId, waiter),
    backgroundTasks: (toolUseId: string | undefined): boolean => backgroundTrackedTasks(state, toolUseId),
    registerExternalTask: (task: ExternalTaskRegistration): void => registerTrackedTask(state, task),
    bindTranscriptSubagent: (acknowledgement: SubagentAcknowledgement): void =>
      bindTranscriptSubagentConversationId(state, acknowledgement),
    hasBackgroundWork: (): boolean => hasBackgroundTasks(state),
    progressExternalTask: (taskId: string, summary: string): boolean =>
      progressTrackedTask(state, taskId, summary),
    completeExternalTask: (taskId: string, completion: ExternalTaskCompletion): boolean =>
      completeReportedTask(state, taskId, completion),
    close: (): void => closeTasks(state),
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
export { isDrawerClosed, subagentDiscoveryTimedOut, taskMethodsOf };
