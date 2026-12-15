import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { lifecycleOfName, logLifecycle, openCall } from "./acp-task-lifecycle.service.ts";
import type { TaskLifecycle, WitnessedRow } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Binds an invocation to the one launch the connection's witness recorded for it (`acp-task-lifecycle.types.ts`).
 * The witness is asked only by the names `agy` itself gave the invocation: its task's name, and its call's own id
 * while that id has named this invocation alone. It is never asked by the id Desktop knows a row by, which this
 * translator may have made up, and which another call of `agy`'s may bear as its own.
 *
 * A token, once bound, is what the invocation's Stop and its watch name: no other launch is ever chosen for it
 * afterwards. A token is one invocation's. What the witness recorded that cannot be one launch of this invocation
 * alone (its task's name claimed by two launches, its two names recorded for different launches, or its launch
 * already another invocation's) is a conflict, which is never undone: nothing is stopped or watched through it.
 *
 * A launch is the invocation's that its names meant when it was witnessed, and stays that invocation's after it has
 * ended: a name is no authority of its own. The witness is asked at each word of a call and at the turn's end
 * (`acp-turn.service.ts`), and once more when the call's id is used again (`openInvocation`), so that a launch
 * recorded under an id belongs to the use the id meant then. A later use of the id is never given it, by the id or
 * by a task's name, on its connection or after it: its rows are recorded as bound to none.
 */

/** What is known of an invocation's launch: its token, that none can be told, or nothing yet. */
type LaunchBinding = string | "conflict" | "ambiguous" | undefined;

function isToken(found: string | undefined): found is string {
  return found !== undefined && found !== "ambiguous";
}

/** Marks the invocation, and the one that holds its launch when one does, as bound to no launch. */
function refuse(state: DrawerState, record: TaskLifecycle, holder?: TaskLifecycle): "conflict" {
  for (const refused of [record, holder]) {
    if (refused !== undefined && refused.launch !== "conflict") {
      refused.launch = "conflict";
      logLifecycle(state, { record: refused, outcome: "launch_binding_conflict" });
      recordRows(state, refused);
    }
  }
  return "conflict";
}

/** Whether the call's own id names this invocation and no other of its connection. */
function isSoleUse(state: DrawerState, record: TaskLifecycle): boolean {
  return record.hasCall && record.sequence === 1 && state.lifecycle.byCall.get(record.callId) === record;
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
 * the id was recorded before this use was known of, so none of it is this use's to take:
 * - one launch that no invocation holds is kept for the earlier use. That use is not bound to it by this, since the
 *   id no longer tells it from a later launch; but no later use is given it, under any name.
 * - more than one launch, while a use of the id holds none: which of them the earlier uses' are cannot be told, so
 *   neither can any be told as this use's. It is bound to none for good, and its rows are recorded so.
 * Launches under an id whose every earlier use holds its own are no earlier use's, and are left for this one to be
 * bound to by its task's name.
 */
function keepEarlierLaunches(state: DrawerState, record: TaskLifecycle, earlier: TaskLifecycle): void {
  const { byFace, byLaunch } = state.lifecycle;
  const found = state.deps.launchBindings?.tokenOf?.(record.callId);
  if (found === undefined) {
    return;
  }
  if (found !== "ambiguous") {
    if (!byLaunch.has(found)) {
      byLaunch.set(found, earlier);
      logLifecycle(state, { record: earlier, outcome: "launch_kept_for_earlier_use" });
    }
    return;
  }
  const held = new Set(byLaunch.values());
  const uses = [...new Set(byFace.values())].filter((use) => use !== record && use.callId === record.callId);
  if (record.owner === "launch" && uses.some((use) => !held.has(use))) {
    refuse(state, record);
  }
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
 * The launch the invocation is bound to, bound now when the witness names exactly one. `ambiguous` while the call's
 * own id is claimed by more than one launch and no task name tells which; nothing while the witness has recorded
 * none, or for an invocation that is no command.
 *
 * The task's name is asked each time, and can only take a binding away: a name more than one launch claims, or one
 * recorded for another launch than the one bound by the call's id, leaves the invocation with no launch for good.
 */
function launchOf(state: DrawerState, record: TaskLifecycle | undefined): LaunchBinding {
  const tokenOf = state.deps.launchBindings?.tokenOf;
  if (record === undefined || record.launch === "conflict" || record.owner !== "launch") {
    return record?.launch;
  }
  if (tokenOf === undefined) {
    return record.launch;
  }
  let byAlias: string | undefined;
  if (record.alias !== undefined) {
    byAlias = tokenOf(record.alias);
  }
  let byCall = record.launch;
  if (byCall === undefined && isSoleUse(state, record)) {
    byCall = tokenOf(record.callId);
  }
  const isContradicted = isToken(byAlias) && isToken(byCall) && byAlias !== byCall;
  if (byAlias === "ambiguous" || isContradicted) {
    return refuse(state, record);
  }
  const token = byAlias ?? byCall;
  if (!isToken(token) || token === record.launch) {
    return token;
  }
  const holder = state.lifecycle.byLaunch.get(token);
  if (holder !== undefined && holder !== record) {
    return refuse(state, record, holder);
  }
  record.launch = token;
  state.lifecycle.byLaunch.set(token, record);
  recordRows(state, record);
  return token;
}

/** Binds an invocation not yet bound, when the witness has recorded its launch since it was last asked. */
function bindLaunch(state: DrawerState, record: TaskLifecycle | undefined): void {
  if (record !== undefined && record.launch === undefined) {
    launchOf(state, record);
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
 * What a row's record says of its invocation's launch: the one it is bound to, or that it is bound to none. Bound to
 * none, a later translator may take the launch recorded under the invocation's name for it only while that name is
 * this invocation's alone: its task's name, or its call's own id while no other invocation bears it. A call id used
 * again names none of its invocations, then or later, whichever of their rows are still shown.
 */
function recordedLaunchOf(state: DrawerState, record: TaskLifecycle): WitnessedRow["launch"] {
  if (record.launch !== undefined) {
    return record.launch;
  }
  let isNamedAlone = isSoleUse(state, record);
  if (record.alias !== undefined) {
    // A task known by its own name alone is its name's first use or it is not the only one that name has meant.
    isNamedAlone =
      state.lifecycle.byAlias.get(record.alias) === record && (record.hasCall || record.sequence === 1);
  }
  if (isNamedAlone) {
    return undefined;
  }
  return "unnamed";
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
    launchName: record.alias ?? record.callId,
    launch: recordedLaunchOf(state, record),
    taskType: row.taskType,
    isBackgrounded: row.isBackgrounded,
    description: row.description,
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
export { bindLaunch, launchHolderOf, launchOf, noteRow, openInvocation };
