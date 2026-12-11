import { abandonAwaitedStops } from "./acp-subagent-stop.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

function clearSubagentBindings(
  state: DrawerState,
  taskId: string,
  options?: { readonly shouldRetire?: boolean },
): void {
  const wasConfirmed = state.authoritativeSubagentTasks.delete(taskId);
  state.unfoundSubagents.delete(taskId);
  const shouldRetire = wasConfirmed || options?.shouldRetire === true;
  for (const [conversationId, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId) {
      if (shouldRetire) {
        state.subagentTaskByConversationId.set(conversationId, null);
      } else {
        state.subagentTaskByConversationId.delete(conversationId);
      }
    }
  }
}

function hasBoundSubagentConversation(state: DrawerState, taskId: string): boolean {
  return [...state.subagentTaskByConversationId.values()].includes(taskId);
}

function bindSubagentConversationId(state: DrawerState, taskId: string, conversationId: string): void {
  if (
    conversationId === state.deps.parentSessionId ||
    state.trackedTasks.get(taskId)?.taskType !== "local_agent"
  ) {
    return;
  }
  const other = state.subagentTaskByConversationId.get(conversationId);
  if (
    other === null ||
    (other !== undefined && other !== taskId && state.authoritativeSubagentTasks.has(other))
  ) {
    return;
  }
  if (state.authoritativeSubagentTasks.has(taskId)) {
    return;
  }
  clearSubagentBindings(state, taskId);
  state.authoritativeSubagentTasks.add(taskId);
  state.subagentTaskByConversationId.set(conversationId, taskId);
  if (other !== undefined && other !== taskId) {
    state.subagentWatchers.get(other)?.bindConversationId(undefined);
  }
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
}

function nextUnboundLocalAgent(state: DrawerState): string | undefined {
  let fallback: string | undefined;
  for (const [taskId, tracked] of state.trackedTasks.entries()) {
    if (tracked.taskType === "local_agent" && !hasBoundSubagentConversation(state, taskId)) {
      if (state.settledToolUses.has(taskId)) {
        return taskId;
      }
      fallback ??= taskId;
    }
  }
  return fallback;
}

/**
 * Tentatively binds a subagent conversation written to the parent `agy` transcript to the oldest unbound live
 * `local_agent` task (preferring one whose spawn call already succeeded) so progress tails and completion
 * `[Message]` frames close the task even on resumed sessions where brain-dir discovery is disabled. Never marks
 * the binding authoritative for `stop_task`.
 */
function bindTranscriptSubagentConversationId(state: DrawerState, conversationId: string): void {
  if (
    conversationId.length === 0 ||
    conversationId === state.deps.parentSessionId ||
    state.subagentTaskByConversationId.has(conversationId)
  ) {
    return;
  }
  const taskId = nextUnboundLocalAgent(state);
  if (taskId === undefined) {
    return;
  }
  state.subagentTaskByConversationId.set(conversationId, taskId);
  abandonAwaitedStops(state, taskId);
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
}

function resolveTrackedTaskId(state: DrawerState, taskIdOrConversationId: string): string | undefined {
  if (state.trackedTasks.has(taskIdOrConversationId)) {
    return taskIdOrConversationId;
  }
  return state.subagentTaskByConversationId.get(taskIdOrConversationId) ?? undefined;
}

export {
  bindSubagentConversationId,
  bindTranscriptSubagentConversationId,
  clearSubagentBindings,
  hasBoundSubagentConversation,
  resolveTrackedTaskId,
};
