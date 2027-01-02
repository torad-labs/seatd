import {
  acknowledgedOf,
  disputeStep,
  holdAcknowledgement,
  isAttributedTo,
  noteNamedByDriver,
  noteSpawnEnded,
  scopeOf,
  settleAcknowledged,
} from "./acp-subagent-acknowledged.service.ts";
import { readAcknowledgement, type SubagentAcknowledgement } from "./acp-subagent-join.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Which `agy` conversation is which subagent row's. A conversation is a row's by one of three findings, and each
 * decides only what it can prove:
 * - `agy` names it in the spawn call's own result through the driver. The call id is the row's, so this is the row's
 *   conversation for everything, a Desktop stop included (`bindSubagentConversationId`);
 * - `agy` acknowledges it in the parent's transcript, which carries no call id. It is a row's only on the whole key
 *   of that join (`acp-subagent-join.policy.ts`): an acknowledgement of this drawer's own conversation and
 *   connection, at a step of that transcript, and the one spawn, known by its call's own id, that could own it
 *   (`acp-subagent-acknowledged.service.ts`). A report from it then ends that row, and it is never cancelled on this
 *   finding. An acknowledgement missing a part of its key, one read for another conversation or connection, and
 *   acknowledgements that cannot be told apart bind nothing: their rows stay as they are, running as far as anything
 *   shows, until `agy` names one through the driver (`bindTranscriptSubagentConversationId`);
 * - a transcript whose head quotes the row's prompt (`acp-subagent-watch.adapter.ts`). It is drawn under the row and
 *   decides nothing else: a prompt is text, and text does not say which row a report ends.
 */

function forgetBindings(
  state: DrawerState,
  taskId: string,
  options?: { readonly shouldRetire?: boolean },
): void {
  const ledger = acknowledgedOf(state);
  const wasConfirmed = state.authoritativeSubagentTasks.delete(taskId);
  state.unfoundSubagents.delete(taskId);
  ledger.covered.delete(taskId);
  const shouldRetire = wasConfirmed || options?.shouldRetire === true;
  for (const [conversationId, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId) {
      ledger.attributed.delete(conversationId);
      if (shouldRetire) {
        state.subagentTaskByConversationId.set(conversationId, null);
      } else {
        state.subagentTaskByConversationId.delete(conversationId);
      }
    }
  }
}

/**
 * A task's row ended: what was bound to it is forgotten. An acknowledgement held for it and other spawns is settled
 * by this no more than before: the row's end does not say whose the acknowledgement was.
 */
function clearSubagentBindings(
  state: DrawerState,
  taskId: string,
  options?: { readonly shouldRetire?: boolean },
): void {
  noteSpawnEnded(state, taskId);
  forgetBindings(state, taskId, options);
  settleAcknowledged(state);
}

function hasBoundSubagentConversation(state: DrawerState, taskId: string): boolean {
  return [...state.subagentTaskByConversationId.values()].includes(taskId);
}

/** Binds the conversation `agy` named in the spawn call's own result: the row's for a report and for a stop. */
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
  forgetBindings(state, taskId);
  noteNamedByDriver(state, { taskId, conversationId });
  state.authoritativeSubagentTasks.add(taskId);
  state.subagentTaskByConversationId.set(conversationId, taskId);
  if (other !== undefined && other !== taskId) {
    state.subagentWatchers.get(other)?.bindConversationId(undefined);
  }
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
  settleAcknowledged(state);
}

/** Tells the log of an acknowledgement that bound no row, by its step and the connection alone. */
function noteUnbound(state: DrawerState, stepIndex: number | undefined, key: string): void {
  state.deps.log?.(
    `seatd-pipe: a subagent acknowledgement bound no row (step=${stepIndex ?? "unnumbered"} generation=${state.lifecycle.generation ?? "unknown"} key=${key})`,
  );
}

/**
 * Takes a subagent conversation `agy` acknowledged in the parent's transcript, as it does on a resumed session whose
 * driver results name none. The acknowledgement says a spawn made the conversation and not which, so it binds only on
 * the whole key of the join, as the one spawn's that could own it (`holdAcknowledgement`); the order rows or
 * acknowledgements came in decides nothing. A step is taken once, and so is a conversation: read again, either is a
 * repeat. An acknowledgement that is not this drawer's to read, is missing a part of its key, or disputes what its
 * step acknowledged binds nothing, and the log is told. Never a binding a `stop_task` may cancel on.
 */
function bindTranscriptSubagentConversationId(
  state: DrawerState,
  acknowledgement: SubagentAcknowledgement,
): void {
  const { conversationId } = acknowledgement;
  if (conversationId.length === 0 || conversationId === state.deps.parentSessionId) {
    return;
  }
  const reading = readAcknowledgement(acknowledgement, scopeOf(state));
  if (reading.kind !== "own") {
    noteUnbound(state, acknowledgement.stepIndex, reading.kind);
    return;
  }
  const { stepIndex } = reading;
  const ledger = acknowledgedOf(state);
  const said = ledger.read.get(stepIndex);
  if (said !== undefined && said !== conversationId) {
    disputeStep(state, stepIndex);
    noteUnbound(state, stepIndex, "disputed");
    return;
  }
  if (said !== undefined || [...ledger.read.values()].includes(conversationId)) {
    return;
  }
  ledger.read.set(stepIndex, conversationId);
  const owner = state.subagentTaskByConversationId.get(conversationId);
  const isSettled = owner === null || (owner !== undefined && state.authoritativeSubagentTasks.has(owner));
  if (isSettled) {
    return;
  }
  holdAcknowledgement(state, { stepIndex, conversationId });
}

/**
 * The row a name is bound to: a task's own key, or the conversation proven to be a subagent row's. A conversation
 * only drawn under a row (its prompt matched) names no row here, so no report or kill ends a row on that match.
 */
function resolveTrackedTaskId(state: DrawerState, taskIdOrConversationId: string): string | undefined {
  if (state.trackedTasks.has(taskIdOrConversationId)) {
    return taskIdOrConversationId;
  }
  const taskId = state.subagentTaskByConversationId.get(taskIdOrConversationId);
  if (taskId === undefined || taskId === null) {
    return undefined;
  }
  const isProven =
    state.authoritativeSubagentTasks.has(taskId) || isAttributedTo(state, taskIdOrConversationId, taskId);
  if (!isProven) {
    return undefined;
  }
  return taskId;
}

export {
  bindSubagentConversationId,
  bindTranscriptSubagentConversationId,
  clearSubagentBindings,
  hasBoundSubagentConversation,
  resolveTrackedTaskId,
};
