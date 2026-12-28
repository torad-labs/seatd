import { lifecycleOfName, moveLifecycle, siblingRowOf } from "./acp-task-lifecycle.service.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * How a row of an invocation ends, by the invocation's record in the ledger (`acp-task-lifecycle.service.ts`): what
 * an end is told as, and when a failure `agy` reports after a stop of this session is the row's end.
 */

type TaskOutcome = "completed" | "failed" | "stopped";

/**
 * How a task is told to have ended. `unreported` is a task seen gone with no one left to say how it ended: a terminal
 * status would be a claim of that, so its row is told that it no longer runs and leaves the list of running rows.
 */
type TaskEnd = TaskOutcome | "unreported";

interface ExternalTaskCompletion {
  readonly status: TaskEnd;
  readonly summary: string;
  readonly shouldRetire?: boolean | undefined;
}

/** A stop was seen to end the row's command, under the row itself or the other row of its invocation. */
function isRowStopped(state: DrawerState, taskId: string): boolean {
  const row = state.trackedTasks.get(taskId);
  const sibling = state.trackedTasks.get(siblingRowOf(state, taskId) ?? "");
  return row?.isStopped === true || sibling?.isStopped === true;
}

/** A stop of this session signalled the launch the invocation still has. */
function isSignalled(record: TaskLifecycle | undefined): record is TaskLifecycle {
  return record?.signalledLaunch !== undefined && record.launch === record.signalledLaunch;
}

/**
 * Whether a failure `agy` reports of the row is not yet the row's end (`confirmedEnd`): a stop signalled its command
 * and nothing has seen the command gone. The row stays, so its call's result is told before the row is listed again.
 */
function isFailureWithheld(state: DrawerState, taskId: string): boolean {
  return isSignalled(lifecycleOfName(state, taskId)) && !isRowStopped(state, taskId);
}

/**
 * How a row ends, or nothing while the command may still be running. A row whose command a stop was seen to end reads
 * stopped. For a launch a stop of this session signalled, a failure `agy` reports is what the signal did, at once or
 * after the stop sees the group gone: the row stays listed until the stop's own watch sees the group gone, which it
 * does even after the turn closes, and then reads stopped. That failure is kept on the rows' records, so that it is told
 * so even when the connection is lost before the group is seen gone (`recordStopOf`). A success `agy` reports is the command's own: it finished
 * before the signal took effect, and its row reads completed.
 */
function confirmedEnd(
  state: DrawerState,
  taskId: string,
  end: ExternalTaskCompletion,
): ExternalTaskCompletion | undefined {
  const row = state.trackedTasks.get(taskId);
  const isStopped = isRowStopped(state, taskId);
  const record = lifecycleOfName(state, taskId);
  if (isSignalled(record)) {
    if (isStopped || end.status === "unreported") {
      return { ...end, status: "stopped" };
    }
    if (end.status === "failed") {
      moveLifecycle(record, "interrupted");
      record.isFailedAfterStop = true;
      return undefined;
    }
  }
  const isCancelPending = row?.isStopPending === true && row.taskType === "local_agent";
  if (isStopped || (isCancelPending && end.status !== "completed")) {
    return { ...end, status: "stopped" };
  }
  return end;
}

export type { ExternalTaskCompletion, TaskEnd, TaskOutcome };
export { confirmedEnd, isFailureWithheld };
