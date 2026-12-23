import type { DrawerState, SubagentStopWaiter } from "./acp-turn-drawer.types.ts";

/*
 * A Desktop `stop_task` of a subagent whose `agy` conversation is not known yet (`acp-session-stop.service.ts`).
 * `agy` names the conversation a moment after the spawn, so the stop waits for the name while the subagent's
 * transcript is still being looked for, and is made the moment the name comes to a subagent still running. When the
 * task ends first, or nothing is looking for the name any more, the stop is given up and says so: Desktop is never
 * told a subagent was stopped that was not, and no stop is left unanswered.
 *
 * A stop that was made (its cancel handed to `agy`) waits here too, for the one thing that lets it be called done:
 * the end of its task's row (`whenTaskEnds`). Nothing here guesses that end, and from the stop on only the driver
 * brings it: a report read from the parent's transcript ends no row a stop was made of
 * (`acp-subagent-cancel.service.ts`).
 */

/** A stop that was made, waiting to learn that the row it was asked of has ended. */
interface EndWatch {
  readonly rowId: string;
  settle(hasEnded: boolean): void;
}

/** The made stops of each drawer, by task. A drawer's own state stays what the turn needs to draw. */
const endWatches = new WeakMap<DrawerState, Map<string, readonly EndWatch[]>>();

/** The drawers that have closed: nothing more is seen of their rows, so no wait for an end is begun on one. */
const closedDrawers = new WeakSet<DrawerState>();

/**
 * Settles `true` once the task's row has ended, and `false` when its drawer closes first, or has closed already,
 * with nothing seen of it. A task with no row has ended already.
 */
function whenTaskEnds(state: DrawerState, taskId: string): Promise<boolean> {
  const tracked = state.trackedTasks.get(taskId);
  if (tracked === undefined) {
    return Promise.resolve(true);
  }
  if (closedDrawers.has(state)) {
    return Promise.resolve(false);
  }
  const ended = Promise.withResolvers<boolean>();
  const watches = endWatches.get(state) ?? new Map<string, readonly EndWatch[]>();
  endWatches.set(state, watches);
  watches.set(taskId, [...(watches.get(taskId) ?? []), { rowId: tracked.rowId, settle: ended.resolve }]);
  return ended.promise;
}

/**
 * Tells the made stops of a task whose row is gone that it ended. A row is taken out only as its end is written
 * (`completeTrackedTask`), right after the task's waiting stops are given up, so this looks once that has finished.
 */
function settleEndedWatches(state: DrawerState, taskId: string): void {
  if (endWatches.get(state)?.has(taskId) !== true) {
    return;
  }
  queueMicrotask((): void => {
    const watches = endWatches.get(state);
    const rowId = state.trackedTasks.get(taskId)?.rowId;
    const waiting = watches?.get(taskId) ?? [];
    const kept = waiting.filter((watch) => watch.rowId === rowId);
    if (kept.length > 0) {
      watches?.set(taskId, kept);
    } else {
      watches?.delete(taskId);
    }
    for (const watch of waiting) {
      if (watch.rowId !== rowId) {
        watch.settle(true);
      }
    }
  });
}

/** The drawer closes: what its rows did from here is not seen, and no made stop is left waiting. */
function closeEndWatches(state: DrawerState): void {
  closedDrawers.add(state);
  const watches = endWatches.get(state);
  endWatches.delete(state);
  for (const waiting of watches?.values() ?? []) {
    for (const watch of waiting) {
      watch.settle(false);
    }
  }
}

/** Keeps a stop for a subagent still running, to be made with its conversation once it is known. */
function awaitSubagentStop(state: DrawerState, taskId: string, waiter: SubagentStopWaiter): void {
  if (
    !(
      state.trackedTasks.get(taskId)?.isNamedSpawn === true &&
      state.subagentWatchers.has(taskId) &&
      !state.unfoundSubagents.has(taskId)
    )
  ) {
    waiter.abandon();
    return;
  }
  if (
    [...state.subagentTaskByConversationId.values()].includes(taskId) &&
    !state.authoritativeSubagentTasks.has(taskId)
  ) {
    waiter.abandon();
    return;
  }
  const waiting = state.pendingSubagentStops.get(taskId) ?? [];
  state.pendingSubagentStops.set(taskId, [...waiting, waiter]);
}

/** Makes the stops Desktop asked of a running subagent before its conversation was known, once it is. */
function stopAwaitedSubagent(state: DrawerState, taskId: string): void {
  const waiting = state.pendingSubagentStops.get(taskId);
  if (waiting === undefined || !state.authoritativeSubagentTasks.has(taskId)) {
    return;
  }
  for (const [conversationId, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId) {
      state.pendingSubagentStops.delete(taskId);
      for (const waiter of waiting) {
        waiter.stop(conversationId);
      }
      return;
    }
  }
}

/** The task ended, or nothing looks for its conversation any more: its waiting stops are given up. */
function abandonAwaitedStops(state: DrawerState, taskId: string): void {
  const waiting = state.pendingSubagentStops.get(taskId) ?? [];
  state.pendingSubagentStops.delete(taskId);
  for (const waiter of waiting) {
    waiter.abandon();
  }
  settleEndedWatches(state, taskId);
}

export { abandonAwaitedStops, awaitSubagentStop, closeEndWatches, stopAwaitedSubagent, whenTaskEnds };
