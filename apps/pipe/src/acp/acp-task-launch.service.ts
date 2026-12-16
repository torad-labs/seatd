import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { type LaunchClaim, launchOwnershipOf } from "./acp-launch-owner.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import { lifecycleOfName, logLifecycle, openCall } from "./acp-task-lifecycle.service.ts";
import type { NamedLaunch, TaskLifecycle, WitnessedRow } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Binds an invocation to the one launch the connection's witness recorded for it (`acp-task-lifecycle.types.ts`).
 * Whose a recorded launch is, is one decision (`acp-launch-owner.policy.ts`), and every launch an invocation is
 * given here is given by it: at each word of a call and at the turn's end (`acp-turn.service.ts`), when a row is
 * shown for it, when a task is tied to it, when its launch is watched, and at a Stop. The witness is asked by the
 * names `agy` itself gave the invocation (its task's name, and its call's own id while that id has named this
 * invocation alone), and a launch found is the invocation's only when the launch's own record names the id `agy`
 * gave its call. A name is no authority of its own, and the id Desktop knows a row by is never asked: this
 * translator may have made it up, and another call of `agy`'s may bear it as its own.
 *
 * The call's id does not say which use of it a launch is of, and the hook may record the next use's launch under
 * the id before that use is drawn here. So once `agy` has named the invocation's task, a launch its call's id finds
 * is its only when that launch was announced as this task: the step is what the hook and `agy` both say of one use.
 * A launch announced as another task, or as none, is left where it is, for the use it was announced for.
 *
 * Once a call's turn is over, by an interrupt or by itself, `agy` may use the call's id again. An invocation whose
 * turn ends over its open call before `agy` named its task has no step to be told by, so it takes by its call's id
 * only what the id held as the turn ended (`bindAtTurnEnd`): a launch first read under the id afterwards is never
 * told as its, here or by whoever reads its rows later. Such a command cannot be stopped; its row ends with what
 * `agy` reports.
 *
 * A token, once bound, is what the invocation's Stop and its watch name: no other launch is ever chosen for it
 * afterwards. A token is one invocation's. What the witness recorded that cannot be one launch of this invocation
 * alone (its task's name claimed by two launches or recorded for another call, its two names recorded for different
 * launches, or its launch already another invocation's) is a conflict, which is never undone: nothing is stopped or
 * watched through it.
 *
 * A launch stays the invocation's after it has ended, and a call id used again begins another invocation. What the
 * witness holds under the id is read once more then (`openInvocation`), so that a launch recorded under it belongs
 * to the use the id meant until then, and no later use is given it. When that reading cannot be made, or finds more
 * than one launch, while an earlier use holds none, what the earlier uses own is not known: the later use is bound to
 * none for good, whatever is read afterwards.
 *
 * Each row is recorded with which invocation it is of (`invocationOf`), so that whoever reads the rows after this
 * connection tells the two rows of one invocation from the rows of two. An invocation still bound to none when its
 * connection is lost is one a later translator may bind by one name only, its call's own id while that names it
 * alone (`waitingNameOf`), and by the same decision.
 */

/** What is known of an invocation's launch: its token, that none can be told, or nothing yet. */
type LaunchBinding = string | "conflict" | "ambiguous" | undefined;

function isToken(found: string | undefined): found is string {
  return found !== undefined && found !== "ambiguous" && found !== "unreadable";
}

/**
 * Marks the invocation, and the one that holds its launch when one does, as bound to no launch.
 *
 * A launch either of them was bound to is nobody's from here on, and its rows are recorded as bound to it. They are
 * recorded again below one at a time, so the launch is first recorded as nobody's, in the one record of it
 * (`acp-carried-refusals.adapter.ts`): a translator that ends before every row is recorded again leaves no row a
 * later one reaches the launch through.
 */
function refuse(state: DrawerState, record: TaskLifecycle, holder?: TaskLifecycle): "conflict" {
  for (const refused of [record, holder]) {
    if (refused?.launch !== undefined && refused.launch !== "conflict") {
      state.deps.launchBindings?.refuseLaunch?.(refused.launch);
    }
  }
  for (const refused of [record, holder]) {
    if (refused !== undefined && refused.launch !== "conflict") {
      refused.launch = "conflict";
      logLifecycle(state, { record: refused, outcome: "launch_binding_conflict" });
      recordRows(state, refused);
    }
  }
  return "conflict";
}

/** Whether the invocation's turn ended over its open call and `agy` has named no task for it since. */
function isCutOff(record: TaskLifecycle): boolean {
  return record.isTurnOver && record.alias === undefined;
}

/**
 * Whether what the call's own id finds may be told as this invocation's: the id names this invocation and no other
 * of its connection, and the invocation is not cut off from it (`isCutOff`).
 */
function isToldByCallId(state: DrawerState, record: TaskLifecycle): boolean {
  const isSoleUse =
    record.hasCall && record.sequence === 1 && state.lifecycle.byCall.get(record.callId) === record;
  return isSoleUse && !isCutOff(record);
}

/** Each row Desktop is shown for the invocation is recorded again, with what is known of its launch now. */
function recordRows(state: DrawerState, record: TaskLifecycle): void {
  for (const name of [record.faceId, record.alias]) {
    const tracked = state.trackedTasks.get(name ?? "");
    if (name !== undefined && tracked !== undefined && state.lifecycle.byRow.get(tracked.rowId) === record) {
      state.deps.launchBindings?.noteRow?.(witnessedRowOf(state, record, { ...tracked, toolUseId: name }));
    }
  }
}

/**
 * A call id was used again, for `record`, and `earlier` was its newest use until now. What the witness holds under
 * the id was recorded before this use was known of, so none of it is this use's to take, and this use may own a
 * launch recorded later only when what every earlier use owns is known:
 * - one launch that no invocation holds is kept for the earlier use. That use is not bound to it by this, since the
 *   id no longer tells it from a later launch; but no later use is given it, under any name.
 * - more than one launch, or a record that could not be read, while a use of the id holds none: which launch the
 *   earlier uses' are cannot be told, so neither can any be told as this use's.
 * - an earlier command still open that holds no launch and is not refused one: a launch recorded under the id from
 *   here on may be its, and nothing recorded says which use it was announced for.
 * In the last two this use is bound to none for good, and its rows are recorded so. A reading that succeeds
 * afterwards gives it nothing: what the id held when it was used again is not what it holds later.
 *
 * Launches under an id whose every earlier use holds its own, or ended with none recorded, are no earlier use's, and
 * are left for this one to be bound to by its task's name.
 */
function keepEarlierLaunches(state: DrawerState, record: TaskLifecycle, earlier: TaskLifecycle): void {
  const { byFace, byLaunch } = state.lifecycle;
  const bindingOf = state.deps.launchBindings?.bindingOf;
  if (bindingOf === undefined) {
    return;
  }
  const found = bindingOf(record.callId);
  const isUntold = found === "ambiguous" || found === "unreadable";
  if (found !== undefined && found !== "ambiguous" && found !== "unreadable" && !byLaunch.has(found.token)) {
    byLaunch.set(found.token, earlier);
    logLifecycle(state, { record: earlier, outcome: "launch_kept_for_earlier_use" });
  }
  const held = new Set(byLaunch.values());
  const uses = [...new Set(byFace.values())].filter((use) => use !== record && use.callId === record.callId);
  const isUnknown = uses.some((use) => !held.has(use) && (isUntold || isAwaitingLaunch(use)));
  if (isUnknown && record.owner === "launch") {
    refuse(state, record);
  }
}

/** Whether a command is still open, bound to no launch and not refused one: a launch may yet be recorded for it. */
function isAwaitingLaunch(use: TaskLifecycle): boolean {
  return use.owner === "launch" && use.launch === undefined && use.phase !== "ended";
}

/**
 * The invocation a `tool_call` announces, by the id Desktop knows it by (`openCall`). When it is a new use of a call
 * id, the launches witnessed under that id until now are kept from it first.
 */
function openInvocation(
  state: DrawerState,
  call: { readonly callId: string; readonly update?: JsonRecord | undefined; readonly card: ToolCard },
): string {
  const earlier = state.lifecycle.byCall.get(call.callId);
  const faceId = openCall(state, call);
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined && earlier !== undefined && record !== earlier) {
    keepEarlierLaunches(state, record, earlier);
    // Before any row of the new use is shown, and whether or not one ever is.
    demoteEarlierUses(state, record);
  }
  return faceId;
}

/**
 * A call id was used again: no invocation under it is its sole use any more, so the rows of an earlier one that is
 * still bound to no launch are recorded again, as rows no launch may be looked up for by that id.
 */
function demoteEarlierUses(state: DrawerState, record: TaskLifecycle): void {
  for (const earlier of new Set(state.lifecycle.byRow.values())) {
    if (earlier !== record && earlier.callId === record.callId && earlier.launch === undefined) {
      recordRows(state, earlier);
    }
  }
}

/**
 * What the witness holds under each name `agy` gave the invocation, and what it is bound to already: under its
 * task's name each time, and under its call's own id while that id tells this invocation alone (`isToldByCallId`)
 * and it is bound to none. A task no call was tied to has no call id that `agy` gave it.
 */
function claimOf(
  state: DrawerState,
  record: TaskLifecycle,
  bindingOf: (name: string) => NamedLaunch,
): LaunchClaim {
  let callId: string | undefined;
  if (record.hasCall) {
    ({ callId } = record);
  }
  let held: string | undefined;
  if (record.launch !== "conflict") {
    held = record.launch;
  }
  let underTask: NamedLaunch;
  if (record.alias !== undefined) {
    underTask = bindingOf(record.alias);
  }
  let underCall: NamedLaunch;
  if (held === undefined && isToldByCallId(state, record)) {
    underCall = bindingOf(record.callId);
  }
  return { callId, held, underCall, underTask, task: record.alias };
}

/**
 * The launch the invocation is bound to, bound now when the one decision of whose a launch is says it is this
 * invocation's (`launchOwnershipOf`) and no other invocation holds it. `ambiguous` while the call's own id is claimed
 * by more than one launch and no task name tells which; nothing while the witness has recorded none, while what it
 * recorded cannot be read, or for an invocation that is no command.
 *
 * The task's name is asked each time, and never gives a launch by itself: a name more than one launch claims, one
 * recorded for another call, or one recorded for another launch than the one bound by the call's id, leaves the
 * invocation with no launch for good. A launch another invocation holds is neither's from then on.
 */
function launchOf(state: DrawerState, record: TaskLifecycle | undefined): LaunchBinding {
  const bindingOf = state.deps.launchBindings?.bindingOf;
  if (record === undefined || record.launch === "conflict" || record.owner !== "launch") {
    return record?.launch;
  }
  if (bindingOf === undefined) {
    return record.launch;
  }
  const { byLaunch } = state.lifecycle;
  const owned = launchOwnershipOf(claimOf(state, record, bindingOf));
  if (owned.kind === "refused") {
    return refuse(state, record, byLaunch.get(owned.rival ?? ""));
  }
  if (owned.kind === "ambiguous") {
    return "ambiguous";
  }
  if (owned.kind !== "own" || owned.token === record.launch) {
    return record.launch;
  }
  const holder = byLaunch.get(owned.token);
  if (holder !== undefined && holder !== record) {
    return refuse(state, record, holder);
  }
  record.launch = owned.token;
  byLaunch.set(owned.token, record);
  recordRows(state, record);
  return owned.token;
}

/** Binds an invocation not yet bound, when the witness has recorded its launch since it was last asked. */
function bindLaunch(state: DrawerState, record: TaskLifecycle | undefined): void {
  if (record !== undefined && record.launch === undefined) {
    launchOf(state, record);
  }
}

/**
 * The turn of an invocation's call ended while the call was open. Its call's id is read here once more, and what
 * was witnessed under it until now is this invocation's; from here on the id is not asked for it while `agy` names
 * it no task (`isCutOff`). A command still bound to none has its rows recorded again, as rows no launch is looked
 * up for.
 */
function bindAtTurnEnd(state: DrawerState, record: TaskLifecycle | undefined): void {
  if (record === undefined) {
    return;
  }
  bindLaunch(state, record);
  record.isTurnOver = true;
  if (record.owner === "launch" && record.launch === undefined) {
    recordRows(state, record);
  }
}

/**
 * The invocation that holds the launch the witness recorded with a name, while it has not ended: the name is that
 * invocation's, whichever invocation its call's id means now. Nothing for a launch that is only kept from later uses
 * (`keepEarlierLaunches`), which is told as nobody's.
 */
function launchHolderOf(state: DrawerState, name: string): TaskLifecycle | undefined {
  const token = state.deps.launchBindings?.tokenOf?.(name);
  if (!isToken(token)) {
    return undefined;
  }
  const holder = state.lifecycle.byLaunch.get(token);
  if (holder?.launch === token && holder.phase !== "ended") {
    return holder;
  }
  return undefined;
}

/**
 * The one name a later translator may take a launch by for an invocation still bound to none: its call's own id,
 * while it tells this invocation alone (`isToldByCallId`). The hook records a launch with the id of the call it was
 * asked about, in the folder of the connection the call was made on, so a launch recorded for the id of a call that
 * is its id's only use was announced for this invocation.
 *
 * Nothing for any other invocation. A task's name is no such name: `agy` may name two calls' tasks alike. A call id
 * used again names none of its uses, then or later, and neither does the id of a call whose turn ended over it
 * with no task named, which `agy` may use again unseen. A task no call was tied to has no call id to be recorded for.
 * And an invocation whose task bears a name no record can hold (`taskOf`) has nothing a later translator could tell
 * its launch by.
 */
function waitingNameOf(state: DrawerState, record: TaskLifecycle): string | undefined {
  if (isToldByCallId(state, record) && taskOf(record) === record.alias) {
    return record.callId;
  }
  return undefined;
}

/**
 * The name `agy` gave the invocation's task, as its rows are recorded with it: what a launch found under its call's
 * id must have been announced as to be its (`acp-launch-owner.policy.ts`), told again wherever its rows are read.
 * Nothing while it has none, and for a name no record may hold.
 */
function taskOf(record: TaskLifecycle): string | undefined {
  if (record.alias === undefined || launchNameOfTask(record.alias) === undefined) {
    return undefined;
  }
  return record.alias;
}

/**
 * What a row's record says of its invocation's launch: the one it is bound to, or that it is bound to none. Bound to
 * none, the row is recorded under the name its launch may be taken by (`waitingNameOf`), and as one no launch may be
 * looked up for when it has no such name.
 */
function recordedLaunchOf(
  state: DrawerState,
  record: TaskLifecycle,
): Pick<WitnessedRow, "launchName" | "launch"> {
  const launchName = record.alias ?? record.callId;
  if (record.launch !== undefined) {
    return { launchName, launch: record.launch };
  }
  const waitingName = waitingNameOf(state, record);
  if (waitingName === undefined) {
    return { launchName, launch: "unnamed" };
  }
  return { launchName: waitingName, launch: undefined };
}

/**
 * Which invocation of its connection a record is, as its rows are recorded with it: the id `agy` gave its call (the
 * name of its task, for a task no call was tied to) and which use of that it is. Two rows that say the same are one
 * invocation's, and are told so wherever they are read again.
 */
function invocationOf(record: TaskLifecycle): string | undefined {
  if (launchNameOfTask(record.callId) === undefined) {
    // No name a record may hold: the row is recorded as one whose invocation is not told.
    return undefined;
  }
  return `${record.callId}#${record.sequence}`;
}

/** What the connection's witness is told of a row Desktop is shown for the invocation. */
function witnessedRowOf(
  state: DrawerState,
  record: TaskLifecycle,
  row: Pick<WitnessedRow, "rowId" | "toolUseId" | "taskType" | "isBackgrounded" | "description">,
): WitnessedRow {
  return {
    rowId: row.rowId,
    toolUseId: row.toolUseId,
    ...recordedLaunchOf(state, record),
    taskType: row.taskType,
    isBackgrounded: row.isBackgrounded,
    description: row.description,
    invocation: invocationOf(record),
    task: taskOf(record),
  };
}

/**
 * Desktop is shown a row for the invocation a name means. A command's row is recorded with its connection's witness,
 * so that the row outlives the connection as the command may (`acp-connection-witnesses.adapter.ts`). Ids alone are
 * written; what the row says is not.
 */
function noteRow(
  state: DrawerState,
  name: string,
  row: { readonly rowId: string; readonly isTask: boolean },
): void {
  const record = lifecycleOfName(state, name);
  if (record === undefined) {
    return;
  }
  // Asked before the row is the invocation's, by each name it has now: its rows are recorded below, this one among
  // them.
  launchOf(state, record);
  if (row.isTask) {
    record.taskRowId = row.rowId;
  } else {
    record.callRowId = row.rowId;
  }
  state.lifecycle.byRow.set(row.rowId, record);
  if (record.owner === "launch") {
    // Every row of the invocation is recorded under the one name it is now known by, so that its rows are told
    // from another invocation's by that name wherever they are read again.
    recordRows(state, record);
  }
}

export type { LaunchBinding };
export { bindAtTurnEnd, bindLaunch, isCutOff, launchHolderOf, launchOf, noteRow, openInvocation };
