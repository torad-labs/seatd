import { agyTaskOf, ownedTaskNameOf } from "./acp-launch-witness.policy.ts";
import { isCutOff, launchHolderOf } from "./acp-task-launch.service.ts";
import { aliasVerdictOf } from "./acp-task-lifecycle.policy.ts";
import { faceOf, logLifecycle, moveLifecycle } from "./acp-task-lifecycle.service.ts";
import type { ControlOwner, LifecycleKind, TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/*
 * Ties a task begun outside its own card to the invocation it is of (`acp-task-lifecycle.types.ts`). A task is tied
 * to its call by the call's own result, or by what the connection's launch witness recorded when `agy` asked its
 * hook. A tie that cannot be made exactly is not made: the task is then known by its own name alone, or, when its
 * name came in a call's result and may not be that call's, is not shown at all.
 *
 * What the witness recorded for a name is one invocation's, not a call id's: the id may have been used again since.
 * While the invocation that holds the launch recorded with the name has not ended, the name is that invocation's
 * (`launchHolderOf`), and is tied to no other use of its id.
 *
 * `agy` may leave two calls running under one task name. The name is the first call's; a later call whose own result
 * names it, while that call holds it, owns a name of its own made from it (`ownedTaskNameOf`), and Desktop is shown a
 * row of its own for it. Each call's row is then stopped through its own launch alone (`acp-launch-owner.policy.ts`).
 *
 * A command whose turn ended over its open call with no task named (`isCutOff`) is tied to a name only by its own
 * call's result, or as the holder of the name's launch. `agy` may have used its call's id again since, unseen here,
 * and a name the witness recorded for that id, or one read from the transcript, may be that use's.
 */

/** A later launch can reuse the raw id without a second row reaching Desktop. An unqualified
 * terminal word then cannot identify the background command. Its named report and Stop still work. */
function isOtherLaunchPossible(state: DrawerState, record: TaskLifecycle): boolean {
  if (!record.isTurnOver || record.owner !== "launch" || record.alias === undefined) {
    return false;
  }
  const binding = state.deps.launchBindings?.callBindingOf?.(record.callId);
  if (record.launch === "conflict" || binding === "ambiguous" || binding === "unreadable") {
    return true;
  }
  return binding !== undefined && record.launch !== undefined && binding.token !== record.launch;
}

/**
 * A turn's synthetic result leaves its call open for the real answer. A step can identify the newest use
 * before its task is drawn: its launch must be witnessed for this id, unclaimed, and every earlier open
 * use must already be bound to a different launch. A reservation alone rules no use out.
 */
function isAmbiguousAnswer(state: DrawerState, callId: string, task: string | undefined): boolean {
  const { byCall, byFace, byAlias, byLaunch } = state.lifecycle;
  const latest = byCall.get(callId);
  if (latest !== undefined && task === undefined && isOtherLaunchPossible(state, latest)) {
    return true;
  }
  if (latest === undefined || latest.sequence === 1) {
    return false;
  }
  const earlier = [...byFace.values()].filter(
    (use) => use !== latest && use.callId === callId && !state.completedTools.has(use.faceId),
  );
  if (earlier.length === 0) {
    return false;
  }
  if (latest.owner !== "launch" || latest.launch !== undefined || latest.alias !== undefined) {
    return true;
  }
  if (task === undefined || byAlias.has(task)) {
    return true;
  }
  const found = state.deps.launchBindings?.bindingOf?.(task);
  if (
    typeof found !== "object" ||
    found.callId !== callId ||
    found.task !== task ||
    byLaunch.has(found.token)
  ) {
    return true;
  }
  return earlier.some((use) => use.launch === undefined || use.launch === "conflict");
}

/**
 * Resolve both ids before drawing a result or retiring a row. Keep an established alias after its end so a
 * duplicate stays answered. While two uses can still be answered, neither the raw id, a reservation nor
 * another call's task identifies which one to complete.
 */
function routeOfUpdate(
  state: DrawerState,
  callId: string | undefined,
  update: { readonly text: string; readonly status: string | undefined; readonly isTerminal: boolean },
): { readonly callId: string; readonly toolCallId: string } | undefined {
  if (callId === undefined) {
    return undefined;
  }
  let task: string | undefined;
  if (update.status === "completed") {
    task = backgroundTaskFromText(update.text)?.taskId;
  }
  if (task !== undefined) {
    const owner = state.lifecycle.byAlias.get(task) ?? launchHolderOf(state, task);
    if (owner?.hasCall === true && owner.callId === callId) {
      return { callId, toolCallId: owner.faceId };
    }
  }
  if (update.isTerminal && isAmbiguousAnswer(state, callId, task)) {
    return undefined;
  }
  return { callId, toolCallId: faceOf(state, callId) };
}

/** A task known by its own name alone: none of this connection's calls could be tied to it. */
function nameOnlyRecord(
  state: DrawerState,
  name: string,
  what: { readonly kind: LifecycleKind; readonly owner: ControlOwner },
): TaskLifecycle {
  const ledger = state.lifecycle;
  const earlier = ledger.byAlias.get(name);
  if (earlier !== undefined && earlier.phase !== "ended") {
    return earlier;
  }
  const record: TaskLifecycle = {
    generation: ledger.generation,
    callId: name,
    sequence: (earlier?.sequence ?? 0) + 1,
    faceId: name,
    kind: what.kind,
    scheduleKind: undefined,
    hasCall: false,
    owner: what.owner,
    phase: "released",
    callRowId: undefined,
    taskRowId: undefined,
    alias: name,
    isTurnOver: false,
    leave: undefined,
    launch: undefined,
  };
  ledger.byAlias.set(name, record);
  return record;
}

/** A task begun outside its own card, to be tied to the invocation it is of. */
interface ExternalTaskLink {
  readonly name: string;
  /** The call the task is said to be of, by the id Desktop knows it by. */
  readonly origin: string | undefined;
  /** The name came in that call's own result, which only `agy` writes: nothing else may stand for the call. */
  readonly isOwnResult: boolean;
  /** A schedule seatd runs itself, which is its own invocation and no call's. */
  readonly isOwnedSchedule: boolean;
  /** `agy`'s own words for the task call it a schedule. Read only for a task no call or launch is known for. */
  readonly isScheduleWorded: boolean;
}

/** What the connection's witness recorded for a task's name. */
interface WitnessedName {
  /** The call the name was announced with, by its id. */
  readonly callId: string | "ambiguous" | undefined;
  /** The invocation that holds the launch the name was announced with, while it has not ended. */
  readonly holder: TaskLifecycle | undefined;
}

/** The invocation the name is claimed for, and whether the witness's word is held against that claim. */
function claimantOf(
  state: DrawerState,
  task: ExternalTaskLink,
  witnessed: WitnessedName,
): { readonly record: TaskLifecycle; readonly isWitnessHeld: boolean } | undefined {
  const { byCall, byFace } = state.lifecycle;
  const claimed = byFace.get(task.origin ?? "");
  if (task.isOwnResult) {
    return claimed && { record: claimed, isWitnessHeld: true };
  }
  if (witnessed.callId === "ambiguous") {
    return undefined;
  }
  // The use of the call that holds the launch, when one does; else the newest use of the call the witness named.
  let seen = byCall.get(witnessed.callId ?? "");
  if (witnessed.holder?.hasCall === true) {
    seen = witnessed.holder;
  }
  // The witnessed call is none this drawer drew (a call read from the transcript has an id of the drawer's own).
  const record = seen ?? claimed;
  if (record === undefined || (isCutOff(record) && record !== witnessed.holder)) {
    return undefined;
  }
  return { record, isWitnessHeld: seen !== undefined };
}

/**
 * A task no call could be tied to. It is a command unless nothing but `agy`'s own words say what it is, and they
 * call it a schedule: the witness records a name only for a launch, so a name it recorded is a command's.
 */
function untiedRecord(
  state: DrawerState,
  task: ExternalTaskLink,
  witnessed: string | "ambiguous" | undefined,
): TaskLifecycle {
  const earlier = state.lifecycle.byAlias.get(task.name);
  if (earlier !== undefined) {
    return earlier;
  }
  if (witnessed === undefined && task.isScheduleWorded) {
    return nameOnlyRecord(state, task.name, { kind: "schedule", owner: "native_schedule" });
  }
  return nameOnlyRecord(state, task.name, { kind: "command", owner: "launch" });
}

/**
 * The call the witness recorded a task's name for, as far as it says which call the task is shown under. A record
 * that could not be read names no one call, as a name two launches claim names none: the task is still shown, and
 * what it is shown under binds no launch (`acp-task-launch.service.ts`).
 */
function witnessedCallOf(state: DrawerState, name: string): string | "ambiguous" | undefined {
  const witnessed = state.deps.launchBindings?.callOf(name);
  if (witnessed === "unreadable") {
    return "ambiguous";
  }
  return witnessed;
}

/**
 * A call whose own result names a task that another call of the connection holds, running or ended: the call is tied
 * to a name of its own made from that one. Nothing when the call cannot take a task, or no such name can be made.
 */
function ownedBeside(
  state: DrawerState,
  record: TaskLifecycle,
  holder: TaskLifecycle | undefined,
  name: string,
): TaskLifecycle | undefined {
  // A holder that has ended still was left under the name: what `agy` reports of it may be either call's.
  if (holder === undefined || holder === record || !holder.hasCall) {
    return undefined;
  }
  const isFree = record.kind === "command" && record.alias === undefined && record.phase !== "ended";
  if (!isFree || holder.callId === record.callId) {
    return undefined;
  }
  const owned = ownedTaskNameOf(name, record.callId);
  if (owned === undefined || state.lifecycle.byAlias.has(owned)) {
    return undefined;
  }
  logLifecycle(state, { record, outcome: "task_owned_beside_another" });
  tieAlias(state, record, owned);
  return record;
}

function tieAlias(state: DrawerState, record: TaskLifecycle, name: string): void {
  record.alias = name;
  state.lifecycle.byAlias.set(name, record);
  moveLifecycle(record, "released");
}

/**
 * The invocation a task begun outside its own card belongs to, tied to it when that can be done exactly. Nothing
 * when the name came in a call's own result and may not be that call's: no task is shown for it then. A task read
 * from the transcript that no call can be tied to is still a task, known by its own name alone.
 */
function linkExternalTask(state: DrawerState, task: ExternalTaskLink): TaskLifecycle | undefined {
  if (task.isOwnedSchedule) {
    return nameOnlyRecord(state, task.name, { kind: "schedule", owner: "owned_schedule" });
  }
  const holder = state.lifecycle.byAlias.get(task.name);
  const witnessed = witnessedCallOf(state, task.name);
  const launchHolder = launchHolderOf(state, task.name);
  const claim = claimantOf(state, task, { callId: witnessed, holder: launchHolder });
  if (claim === undefined) {
    if (task.isOwnResult) {
      return undefined;
    }
    return untiedRecord(state, task, witnessed);
  }
  const { record } = claim;
  let heldWitness: typeof witnessed;
  if (claim.isWitnessHeld) {
    heldWitness = witnessed;
  }
  const isSaidSchedule = !task.isOwnResult && witnessed === undefined && task.isScheduleWorded;
  const verdict = aliasVerdictOf({
    claimant: record,
    holder,
    witnessed: heldWitness,
    launchHolder,
    isSaidSchedule,
  });
  if (verdict.kind === "known") {
    return record;
  }
  if (verdict.kind === "refuse") {
    if (task.isOwnResult) {
      const owned = ownedBeside(state, record, holder, task.name);
      if (owned === undefined) {
        logLifecycle(state, { record, outcome: `task_refused_${verdict.reason}` });
      }
      return owned;
    }
    logLifecycle(state, { record, outcome: `task_refused_${verdict.reason}` });
    return untiedRecord(state, task, witnessed);
  }
  if (verdict.kind === "adopt" && holder?.taskRowId !== undefined) {
    record.taskRowId = holder.taskRowId;
    state.lifecycle.byRow.set(holder.taskRowId, record);
  }
  tieAlias(state, record, task.name);
  return record;
}

/**
 * Whether `agy`'s task name `name` is one more than one call was ever left under (`ownedBeside`): what `agy` reports
 * of the name then says nothing of which call's command it means, however late it comes and whichever has ended.
 */
function isTaskNameShared(state: DrawerState, name: string): boolean {
  for (const alias of state.lifecycle.byAlias.keys()) {
    if (alias !== name && agyTaskOf(alias) === name) {
      return true;
    }
  }
  return false;
}

export type { ExternalTaskLink };
export { isTaskNameShared, linkExternalTask, routeOfUpdate };
