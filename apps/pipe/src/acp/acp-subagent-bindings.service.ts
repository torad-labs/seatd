import {
  joinOf,
  readAcknowledgement,
  type SubagentAcknowledgement,
  type SubagentJoin,
  type TranscriptScope,
} from "./acp-subagent-join.policy.ts";
import { abandonAwaitedStops } from "./acp-subagent-stop.service.ts";
import { lifecycleOfName } from "./acp-task-lifecycle.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Which `agy` conversation is which subagent row's. A conversation is a row's by one of three findings, and each
 * decides only what it can prove:
 * - `agy` names it in the spawn call's own result over ACP. The call id is the row's, so this is the row's
 *   conversation for everything, a Desktop stop included (`bindSubagentConversationId`);
 * - `agy` acknowledges it in the parent's transcript, which carries no call id. It is a row's only on the whole key
 *   of that join (`acp-subagent-join.policy.ts`): an acknowledgement of this drawer's own conversation and
 *   connection, at a step of that transcript, and the one row, known by its call's own id, that could own it. A
 *   report from it then ends that row, and it is never cancelled on this finding. An acknowledgement missing a part
 *   of its key, one read for another conversation or connection, and acknowledgements that cannot be told apart
 *   bind nothing: their rows stay as they are, running as far as anything shows, until `agy` names one over ACP
 *   (`bindTranscriptSubagentConversationId`);
 * - a transcript whose head quotes the row's prompt (`acp-subagent-watch.adapter.ts`). It is drawn under the row and
 *   decides nothing else: a prompt is text, and text does not say which row a report ends.
 */

interface Acknowledged {
  /** The conversation each step of the parent's transcript was first read as acknowledging: a step is taken once. */
  readonly read: Map<number, string>;
  /** Of those, the ones whose row is not settled yet. */
  readonly held: Map<number, string>;
  /** Rows whose acknowledgements could not be told apart: nothing but `agy` naming one over ACP binds it now. */
  readonly covered: Set<string>;
  /** Conversations bound to a row as the only one it could be, by the key each was joined on: a report ends that row. */
  readonly attributed: Map<string, SubagentJoin>;
}

const acknowledgedByDrawer = new WeakMap<DrawerState, Acknowledged>();

function acknowledgedOf(state: DrawerState): Acknowledged {
  let ledger = acknowledgedByDrawer.get(state);
  if (ledger === undefined) {
    ledger = { read: new Map(), held: new Map(), covered: new Set(), attributed: new Map() };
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

/** The conversation and connection this drawer's rows are of: the scope an acknowledgement must be read in. */
function scopeOf(state: DrawerState): TranscriptScope {
  return { parentConversationId: state.deps.parentSessionId, generation: state.lifecycle.generation };
}

/** The id `agy` gave the call a row is of, which is not the face Desktop is shown; none for a row tied to no call. */
function invocationOf(state: DrawerState, taskId: string): string | undefined {
  const record = lifecycleOfName(state, taskId);
  if (record?.hasCall !== true) {
    return undefined;
  }
  return record.callId;
}

function attribute(state: DrawerState, join: SubagentJoin): void {
  const { taskId, conversationId } = join;
  const drawnUnder = state.subagentTaskByConversationId.get(conversationId);
  for (const [other, mappedTaskId] of state.subagentTaskByConversationId.entries()) {
    if (mappedTaskId === taskId && other !== conversationId) {
      // A transcript the row's prompt matched is not the conversation `agy` acknowledged for it.
      state.subagentTaskByConversationId.delete(other);
    }
  }
  state.subagentTaskByConversationId.set(conversationId, taskId);
  acknowledgedOf(state).attributed.set(conversationId, join);
  abandonAwaitedStops(state, taskId);
  if (typeof drawnUnder === "string" && drawnUnder !== taskId) {
    state.subagentWatchers.get(drawnUnder)?.bindConversationId(undefined);
  }
  state.subagentWatchers.get(taskId)?.bindConversationId(conversationId);
}

/**
 * Settles the acknowledgements held against the rows that could own them (`joinOf`). One of each, on a whole key, is
 * a binding. A set no one can pair leaves its rows to be named over ACP: they take no later acknowledgement, so the
 * next subagent's is told from theirs. Fewer acknowledgements than rows waits for the rest.
 */
function settleAcknowledged(state: DrawerState): void {
  const ledger = acknowledgedOf(state);
  const unnamed = unnamedSubagents(state, ledger);
  const verdict = joinOf({
    scope: scopeOf(state),
    held: [...ledger.held].map(([stepIndex, conversationId]) => ({ stepIndex, conversationId })),
    unnamed: unnamed.map((taskId) => ({ taskId, invocationId: invocationOf(state, taskId) })),
  });
  if (verdict.kind === "waiting") {
    return;
  }
  ledger.held.clear();
  if (verdict.kind === "bound") {
    attribute(state, verdict.join);
  } else if (verdict.kind === "unpaired") {
    for (const unpaired of unnamed) {
      ledger.covered.add(unpaired);
    }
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

/** Forgets a held acknowledgement of the conversation: `agy` named that conversation's row over ACP. */
function dropHeld(ledger: Acknowledged, conversationId: string): void {
  for (const [stepIndex, held] of ledger.held) {
    if (held === conversationId) {
      ledger.held.delete(stepIndex);
    }
  }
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
  dropHeld(ledger, conversationId);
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
 * One step acknowledges one spawn. A step read again as acknowledging another conversation is believed for neither:
 * what it first acknowledged is held no longer, and a row attributed on it is as it was before, taking no later
 * acknowledgement.
 */
function disputeStep(state: DrawerState, stepIndex: number): void {
  const ledger = acknowledgedOf(state);
  ledger.held.delete(stepIndex);
  for (const [conversationId, join] of ledger.attributed) {
    if (join.stepIndex === stepIndex) {
      ledger.attributed.delete(conversationId);
      state.subagentTaskByConversationId.delete(conversationId);
      state.subagentWatchers.get(join.taskId)?.bindConversationId(undefined);
      ledger.covered.add(join.taskId);
    }
  }
}

/** Tells the log of an acknowledgement that bound no row, by its step and the connection alone. */
function noteUnbound(state: DrawerState, stepIndex: number | undefined, key: string): void {
  state.deps.log?.(
    `seatd-pipe: a subagent acknowledgement bound no row (step=${stepIndex ?? "unnumbered"} generation=${state.lifecycle.generation ?? "unknown"} key=${key})`,
  );
}

/**
 * Takes a subagent conversation `agy` acknowledged in the parent's transcript, as it does on a resumed session whose
 * ACP results name none. The acknowledgement says a spawn made the conversation and not which, so it binds only on
 * the whole key of the join, as the one row's that could own it (`settleAcknowledged`); the order rows or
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
  ledger.held.set(stepIndex, conversationId);
  settleAcknowledged(state);
}

/** Whether the conversation was attributed to this row, and the row is still of the invocation it was joined to. */
function isAttributedTo(state: DrawerState, conversationId: string, taskId: string): boolean {
  const join = acknowledgedOf(state).attributed.get(conversationId);
  return join?.taskId === taskId && join.invocationId === invocationOf(state, taskId);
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
