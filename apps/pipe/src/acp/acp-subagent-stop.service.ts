import type { DrawerState, SubagentStopWaiter } from "./acp-turn-drawer.types.ts";

/*
 * A Desktop `stop_task` of a subagent whose `agy` conversation is not known yet (`acp-session-stop.service.ts`).
 * `agy` names the conversation a moment after the spawn, so the stop waits for the name while the subagent's
 * transcript is still being looked for, and is made the moment the name comes to a subagent still running. When the
 * task ends first, or nothing is looking for the name any more, the stop is given up and says so: Desktop is never
 * told a subagent was stopped that was not, and no stop is left unanswered.
 */

/** Keeps a stop for a subagent still running, to be made with its conversation once it is known. */
function awaitSubagentStop(state: DrawerState, taskId: string, waiter: SubagentStopWaiter): void {
  if (
    !(
      state.trackedTasks.get(taskId)?.isAcpSpawn === true &&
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
}

export { abandonAwaitedStops, awaitSubagentStop, stopAwaitedSubagent };
