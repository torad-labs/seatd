import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * A Desktop `stop_task` of a subagent whose `agy` conversation is not known yet (`acp-session-stop.service.ts`).
 * `agy` names the conversation a moment after the spawn, so the stop is kept and made the moment it is named,
 * unless the task ends first.
 */

/** Keeps `stop` for a subagent still running, to be called with its conversation once it is known. */
function awaitSubagentStop(state: DrawerState, taskId: string, stop: (conversationId: string) => void): void {
  if (state.trackedTasks.has(taskId)) {
    state.pendingSubagentStops.set(taskId, stop);
  }
}

/** A stop Desktop asked for before the subagent's conversation was known is made now that it is. */
function stopIfAwaited(state: DrawerState, taskId: string, conversationId: string): void {
  const stop = state.pendingSubagentStops.get(taskId);
  state.pendingSubagentStops.delete(taskId);
  stop?.(conversationId);
}

export { awaitSubagentStop, stopIfAwaited };
