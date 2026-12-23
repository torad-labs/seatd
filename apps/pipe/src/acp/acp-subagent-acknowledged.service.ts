import {
  groupsOf,
  type HeldAcknowledgement,
  joinOf,
  type SpawnCandidate,
  type SubagentJoin,
  type TranscriptScope,
} from "./acp-subagent-join.policy.ts";
import { abandonAwaitedStops } from "./acp-subagent-stop.service.ts";
import { lifecycleOfName } from "./acp-task-lifecycle.service.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * The subagent conversations `agy` acknowledged in the parent's transcript, held against the spawns that could own
 * them until one is proven a row's (`acp-subagent-bindings.service.ts`, `acp-subagent-join.policy.ts`).
 *
 * An acknowledgement says a spawn made a conversation and not which spawn. Which spawns could have is fixed when it
 * is read: every spawn of the connection no conversation was proven for by then, whether its row still runs or has
 * ended, because `agy` writes an acknowledgement and tells a row's end on two channels that are read apart. A spawn
 * leaves an acknowledgement's set only when `agy` names it through the driver, which is the one thing that tells two
 * spawns apart. Its row ending never does: a spawn that failed unnamed stays in the sets it was in and is held with
 * what is read after, so an acknowledgement it could own is not the last running row's for want of another, and the
 * failed spawn's report never ends that row.
 *
 * The cost is taken knowingly. A spawn that ended unnamed and was never acknowledged stays a possible owner of what
 * is read later on its connection, so the acknowledgements it makes ambiguous attribute nothing: those rows end only
 * on the driver's word or a stop, and never falsely.
 */

/** An acknowledgement whose row is not settled, and the spawns that could own it, by their tasks. */
interface Held {
  readonly conversationId: string;
  readonly candidates: Set<string>;
}

interface Acknowledged {
  /** The conversation each step of the parent's transcript was first read as acknowledging: a step is taken once. */
  readonly read: Map<number, string>;
  /** Of those, the ones whose row is not settled yet. */
  readonly held: Map<number, Held>;
  /**
   * Rows whose acknowledgements could not be told apart: nothing but `agy` naming one through the driver binds it
   * now.
   */
  readonly covered: Set<string>;
  /** Conversations bound to a row as the only one it could be, by the key each was joined on: a report ends that row. */
  readonly attributed: Map<string, SubagentJoin>;
  /**
   * Spawns whose row ended with no conversation proven for them and no acknowledgement known to be theirs: one read
   * later may be.
   */
  readonly ended: Set<string>;
}

const acknowledgedByDrawer = new WeakMap<DrawerState, Acknowledged>();

function acknowledgedOf(state: DrawerState): Acknowledged {
  let ledger = acknowledgedByDrawer.get(state);
  if (ledger === undefined) {
    ledger = {
      read: new Map(),
      held: new Map(),
      covered: new Set(),
      attributed: new Map(),
      ended: new Set(),
    };
    acknowledgedByDrawer.set(state, ledger);
  }
  return ledger;
}

/** Whether a conversation was attributed to the task's row. */
function hasAttribution(ledger: Acknowledged, taskId: string): boolean {
  return [...ledger.attributed.values()].some((join) => join.taskId === taskId);
}

/** Subagent rows no conversation is proven for, whose acknowledgement may still come. */
function unnamedSubagents(state: DrawerState, ledger: Acknowledged): readonly string[] {
  const unnamed: string[] = [];
  for (const [taskId, tracked] of state.trackedTasks.entries()) {
    const isSettled =
      state.authoritativeSubagentTasks.has(taskId) ||
      ledger.covered.has(taskId) ||
      hasAttribution(ledger, taskId);
    if (tracked.taskType === "local_agent" && !isSettled) {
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

/** A spawn an acknowledgement could be of, as it stands now: its row still running, or ended. */
function candidateOf(state: DrawerState, taskId: string): SpawnCandidate {
  if (state.trackedTasks.get(taskId)?.taskType !== "local_agent") {
    return { taskId, invocationId: undefined, hasEnded: true };
  }
  return { taskId, invocationId: invocationOf(state, taskId), hasEnded: false };
}

function heldOf(state: DrawerState, ledger: Acknowledged): readonly HeldAcknowledgement[] {
  return [...ledger.held].map(([stepIndex, kept]) => ({
    stepIndex,
    conversationId: kept.conversationId,
    candidates: [...kept.candidates].map((taskId) => candidateOf(state, taskId)),
  }));
}

/**
 * Settles one group of held acknowledgements against the spawns that could own them (`joinOf`). One of each, on a
 * whole key, is a binding. As many acknowledgements as spawns and no one pairing means each spawn has had its
 * acknowledgement: none takes a later one, so the next subagent's is told from theirs, and the running ones are left
 * to be named through the driver. Fewer acknowledgements than spawns waits for the rest, whichever of those spawns
 * have ended.
 */
function settleGroup(state: DrawerState, group: readonly HeldAcknowledgement[]): void {
  const ledger = acknowledgedOf(state);
  const verdict = joinOf({ scope: scopeOf(state), held: group });
  if (verdict.kind === "waiting") {
    return;
  }
  for (const { stepIndex, candidates } of group) {
    ledger.held.delete(stepIndex);
    for (const { taskId, hasEnded } of candidates) {
      ledger.ended.delete(taskId);
      if (verdict.kind === "unpaired" && !hasEnded) {
        ledger.covered.add(taskId);
      }
    }
  }
  if (verdict.kind === "bound") {
    attribute(state, verdict.join);
  }
}

/** Settles what is held, each group of acknowledgements that shares no spawn with another by itself (`groupsOf`). */
function settleAcknowledged(state: DrawerState): void {
  for (const group of groupsOf(heldOf(state, acknowledgedOf(state)))) {
    settleGroup(state, group);
  }
}

/** Holds an acknowledgement just read against every spawn that could own it, running or ended, and settles. */
function holdAcknowledgement(
  state: DrawerState,
  acknowledgement: { readonly stepIndex: number; readonly conversationId: string },
): void {
  const ledger = acknowledgedOf(state);
  ledger.held.set(acknowledgement.stepIndex, {
    conversationId: acknowledgement.conversationId,
    candidates: new Set([...unnamedSubagents(state, ledger), ...ledger.ended]),
  });
  settleAcknowledged(state);
}

/**
 * `agy` named the spawn's conversation through the driver. An acknowledgement of that conversation is settled by it,
 * and the spawn is no other acknowledgement's: this is what tells it from the spawns it was held with.
 */
function noteNamedByDriver(
  state: DrawerState,
  named: { readonly taskId: string; readonly conversationId: string },
): void {
  const ledger = acknowledgedOf(state);
  ledger.attributed.delete(named.conversationId);
  for (const [stepIndex, kept] of ledger.held) {
    if (kept.conversationId === named.conversationId) {
      ledger.held.delete(stepIndex);
    } else {
      kept.candidates.delete(named.taskId);
    }
  }
}

/**
 * A task's row ended. A subagent spawn no conversation was proven for is still one an acknowledgement may be of:
 * those it was held with keep it, and it is held with those read later.
 */
function noteSpawnEnded(state: DrawerState, taskId: string): void {
  const ledger = acknowledgedOf(state);
  const isSettled =
    state.authoritativeSubagentTasks.has(taskId) ||
    ledger.covered.has(taskId) ||
    hasAttribution(ledger, taskId);
  if (lifecycleOfName(state, taskId)?.kind === "subagent" && !isSettled) {
    ledger.ended.add(taskId);
  }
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

/** Whether the conversation was attributed to this row, and the row is still of the invocation it was joined to. */
function isAttributedTo(state: DrawerState, conversationId: string, taskId: string): boolean {
  const join = acknowledgedOf(state).attributed.get(conversationId);
  return join?.taskId === taskId && join.invocationId === invocationOf(state, taskId);
}

export {
  acknowledgedOf,
  disputeStep,
  holdAcknowledgement,
  isAttributedTo,
  noteNamedByDriver,
  noteSpawnEnded,
  scopeOf,
  settleAcknowledged,
};
