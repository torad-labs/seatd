import { abandonAwaitedStops } from "./acp-subagent-stop.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Which `agy` conversation is which subagent row's. A conversation is a row's by one of three findings, and each
 * decides only what it can prove:
 * - `agy` names it in the spawn call's own result over ACP. The call id is the row's, so this is the row's
 *   conversation for everything, a Desktop stop included (`bindSubagentConversationId`);
 * - `agy` acknowledges it in the parent's transcript, which carries no call id. It is a row's only when no other row
 *   could own it: one subagent without a conversation, one acknowledgement without a row. A report from it then ends
 *   that row, and it is never cancelled on this finding. Acknowledgements that cannot be told apart bind nothing: their
 *   rows stay as they are, running as far as anything shows, until `agy` names one over ACP
 *   (`bindTranscriptSubagentConversationId`);
 * - a transcript whose head quotes the row's prompt (`acp-subagent-watch.adapter.ts`). It is drawn under the row and
 *   decides nothing else: a prompt is text, and text does not say which row a report ends.
 */

interface Acknowledged {
  /** Conversations acknowledged in the parent's transcript whose row is not settled yet. */
  readonly held: Set<string>;
  /** Rows whose acknowledgements could not be told apart: nothing but `agy` naming one over ACP binds it now. */
  readonly covered: Set<string>;
  /** Conversations bound to a row as the only one it could be: a report from one ends that row. */
  readonly attributed: Set<string>;
}

const acknowledgedByDrawer = new WeakMap<DrawerState, Acknowledged>();

function acknowledgedOf(state: DrawerState): Acknowledged {
  let ledger = acknowledgedByDrawer.get(state);
  if (ledger === undefined) {
    ledger = { held: new Set(), covered: new Set(), attributed: new Set() };
    acknowledgedByDrawer.set(state, ledger);
  }
  return ledger;
}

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

/** Subagent rows no conversation is proven for, whose acknowledgement may still come. */
function unnamedSubagents(state: DrawerState, ledger: Acknowledged): readonly string[] {
  const named = new Set<string>(state.authoritativeSubagentTasks);
  for (const [conversationId, taskId] of state.subagentTaskByConversationId.entries()) {
    if (taskId !== null && ledger.attributed.has(conversationId)) {
      named.add(taskId);
    }
  }
  const unnamed: string[] = [];
  for (const [taskId, tracked] of state.trackedTasks.entries()) {
    if (tracked.taskType === "local_agent" && !named.has(taskId) && !ledger.covered.has(taskId)) {
      unnamed.push(taskId);
    }
  }
  return unnamed;
}

function attribute(state: DrawerState, taskId: string, conversationId: string): void {
  const drawnUnder = state.subagentTaskByConversationId.get(conversationId);
  for (const [other, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId && other !== conversationId) {
      // A transcript the row's prompt matched is not the conversation `agy` acknowledged for it.
      state.subagentTaskByConversationId.delete(other);
    }
  }
  state.subagentTaskByConversationId.set(conversationId, taskId);
  acknowledgedOf(state).attributed.add(conversationId);
  abandonAwaitedStops(state, taskId);
  if (typeof drawnUnder === "string" && drawnUnder !== taskId) {
    state.subagentWatchers.get(drawnUnder)?.bindConversationId(undefined);
  }
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
}

/**
 * Settles the acknowledgements held against the rows that could own them. One of each is a binding. As many of each,
 * more than one, are a set no one can pair: those rows are left to be named over ACP and take no later
 * acknowledgement, so the next subagent's is told from theirs. Fewer acknowledgements than rows waits for the rest.
 */
function settleAcknowledged(state: DrawerState): void {
  const ledger = acknowledgedOf(state);
  const unnamed = unnamedSubagents(state, ledger);
  if (unnamed.length === 0) {
    ledger.held.clear();
    return;
  }
  if (ledger.held.size < unnamed.length) {
    return;
  }
  const [taskId] = unnamed;
  const [conversationId] = ledger.held;
  const isOnlyOwner = unnamed.length === 1 && ledger.held.size === 1;
  ledger.held.clear();
  if (isOnlyOwner && taskId !== undefined && conversationId !== undefined) {
    attribute(state, taskId, conversationId);
    return;
  }
  for (const unpaired of unnamed) {
    ledger.covered.add(unpaired);
  }
}

/** A task ended, or is being named anew: what was bound to it is forgotten, and what waited on it is settled. */
function clearSubagentBindings(
  state: DrawerState,
  taskId: string,
  options?: { readonly shouldRetire?: boolean },
): void {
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
  const ledger = acknowledgedOf(state);
  forgetBindings(state, taskId);
  ledger.held.delete(conversationId);
  ledger.attributed.delete(conversationId);
  state.authoritativeSubagentTasks.add(taskId);
  state.subagentTaskByConversationId.set(conversationId, taskId);
  if (other !== undefined && other !== taskId) {
    state.subagentWatchers.get(other)?.bindConversationId(undefined);
  }
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
  settleAcknowledged(state);
}

/**
 * Takes a subagent conversation `agy` acknowledged in the parent's transcript, as it does on a resumed session whose
 * ACP results name none. The acknowledgement says a spawn made the conversation and not which, so it binds only as
 * the one row's that could own it (`settleAcknowledged`); the order rows or acknowledgements came in decides nothing.
 * Never a binding a `stop_task` may cancel on.
 */
function bindTranscriptSubagentConversationId(state: DrawerState, conversationId: string): void {
  if (conversationId.length === 0 || conversationId === state.deps.parentSessionId) {
    return;
  }
  const ledger = acknowledgedOf(state);
  const owner = state.subagentTaskByConversationId.get(conversationId);
  const isSettled =
    owner === null ||
    ledger.attributed.has(conversationId) ||
    (owner !== undefined && state.authoritativeSubagentTasks.has(owner));
  if (isSettled) {
    return;
  }
  ledger.held.add(conversationId);
  settleAcknowledged(state);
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
    state.authoritativeSubagentTasks.has(taskId) ||
    acknowledgedOf(state).attributed.has(taskIdOrConversationId);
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
