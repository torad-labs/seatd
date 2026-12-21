import { describeError } from "./acp-error.policy.ts";
import { agyTaskOf } from "./acp-launch-witness.policy.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";
import { completeReportedTask } from "./acp-subagent-cancel.service.ts";
import { launchOf } from "./acp-task-launch.service.ts";
import { logLifecycle } from "./acp-task-lifecycle.service.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import { isTaskNameShared } from "./acp-task-link.service.ts";
import { endUnreported } from "./acp-task-unconfirmed.service.ts";
import { endReportedLate } from "./acp-task-unreported.service.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import type { ExternalTaskCompletion } from "./acp-turn-tasks.service.ts";

/*
 * What `agy` reports of a task's name that more than one call was left under (`isTaskNameShared`,
 * `acp-task-link.service.ts`). The report says one of their commands ended, and not which: it ends no row. It is
 * taken as the sign to look instead. The command of every call left under the name is watched through the
 * connection's own witness, with no signal, and each call's row ends once its own launch's group is seen gone, told no
 * terminal status, as any command nobody reported the end of (`acp-task-unconfirmed.service.ts`). A call bound to no
 * one launch is not watched: its row stays listed until a Stop of it finds it gone.
 */

/** Ends the row of the call known by `name` once its own launch is seen gone, if it is still that call's open row. */
function watchOwnLaunch(state: DrawerState, name: string, record: TaskLifecycle): void {
  const rowId = state.trackedTasks.get(name)?.rowId;
  const token = launchOf(state, record);
  if (rowId === undefined || token === undefined || token === "ambiguous" || token === "conflict") {
    return;
  }
  const seen = state.deps.watchLaunch?.({ taskId: name, token });
  if (seen === undefined) {
    return;
  }
  const endOnceGone = async (isGone: boolean): Promise<void> => {
    if (!isGone) {
      return;
    }
    await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
    if (state.trackedTasks.get(name)?.rowId === rowId && record.phase !== "ended") {
      endUnreported(state, name, "shared_task_exit_seen_by_watch");
    }
  };
  void seen.then(endOnceGone).catch((error: unknown): void => {
    state.deps.log?.(
      `seatd-pipe: the end of a command under a shared task was not drawn (${describeError(error)})`,
    );
  });
}

/**
 * Ends a task on a report of `agy`'s, as any task's report ends it, unless more than one call was left under its
 * name: then no row ends on it, and the command of each call still open under the name is watched instead.
 */
function completeNamedTask(state: DrawerState, taskId: string, completion: ExternalTaskCompletion): boolean {
  if (!isTaskNameShared(state, taskId)) {
    return endReportedLate(state, taskId, completion) || completeReportedTask(state, taskId, completion);
  }
  state.deps.log?.(
    `seatd-pipe: a report of task ${taskId} was not drawn: more than one call was left under it`,
  );
  for (const [name, record] of state.lifecycle.byAlias) {
    if (agyTaskOf(name) === taskId && record.phase !== "ended") {
      logLifecycle(state, { record, outcome: "shared_task_watched" });
      watchOwnLaunch(state, name, record);
    }
  }
  return false;
}

/** The drawer's own handling of `agy`'s task reports, in place of the one that ends a row on any report. */
function sharedTaskMethodsOf(state: DrawerState): {
  completeExternalTask(taskId: string, completion: ExternalTaskCompletion): boolean;
} {
  return {
    completeExternalTask: (taskId: string, completion: ExternalTaskCompletion): boolean =>
      completeNamedTask(state, taskId, completion),
  };
}

export { sharedTaskMethodsOf };
