import { lifecycleOfName, logLifecycle } from "./acp-task-lifecycle.service.ts";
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

/** Each row Desktop is shown for the invocation is recorded again, now with the launch it is bound to. */
function recordRows(state: DrawerState, record: TaskLifecycle): void {
  for (const name of [record.faceId, record.alias]) {
    const tracked = state.trackedTasks.get(name ?? "");
    if (name !== undefined && tracked !== undefined && state.lifecycle.byRow.get(tracked.rowId) === record) {
      state.deps.launchBindings?.noteRow?.(witnessedRowOf(record, { ...tracked, toolUseId: name }));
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

/** What the connection's witness is told of a row Desktop is shown for the invocation. */
function witnessedRowOf(
  record: TaskLifecycle,
  row: Pick<WitnessedRow, "rowId" | "toolUseId" | "taskType" | "isBackgrounded" | "description">,
): WitnessedRow {
  return {
    rowId: row.rowId,
    toolUseId: row.toolUseId,
    launchName: record.alias ?? record.callId,
    launch: record.launch,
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
  // Bound before the row is the invocation's: the rows it already has are recorded again, and this one once, below.
  bindLaunch(state, record);
  if (row.isTask) {
    record.taskRowId = row.rowId;
  } else {
    record.callRowId = row.rowId;
  }
  state.lifecycle.byRow.set(row.rowId, record);
  const tracked = state.trackedTasks.get(name);
  if (record.owner === "launch" && tracked !== undefined) {
    state.deps.launchBindings?.noteRow?.(witnessedRowOf(record, { ...tracked, toolUseId: name }));
  }
}

export type { LaunchBinding };
export { bindLaunch, launchOf, noteRow };
