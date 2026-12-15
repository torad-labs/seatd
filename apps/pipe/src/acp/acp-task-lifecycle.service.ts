import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import {
  faceIdOf,
  kindOfCall,
  lifecycleLineOf,
  nextPhaseOf,
  ownerOfKind,
  scheduleKindOfCall,
} from "./acp-task-lifecycle.policy.ts";
import type { LifecycleEvent, LifecycleLedger, TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * The ledger of a connection's invocations (`acp-task-lifecycle.types.ts`), kept by the turn drawer: a record begins
 * with a call, takes the task `agy` leaves of it (`acp-task-link.service.ts`), and ends once. What is decided of an
 * invocation is said in the log by ids alone.
 */

/** The ledger of one connection, named in the log by that connection's own generation (`AcpConnection.generation`). */
function createLifecycleLedger(generation: string | undefined): LifecycleLedger {
  return {
    generation,
    byCall: new Map(),
    byFace: new Map(),
    byAlias: new Map(),
    byRow: new Map(),
  };
}

/**
 * Writes a decision's line. What every call does (being drawn, left running, ended) writes none: a line is for what
 * was refused, left unconfirmed or answered to Desktop, and for a call id used again.
 */
function logLifecycle(
  state: DrawerState,
  entry: {
    readonly requestId?: string | undefined;
    readonly record: TaskLifecycle | undefined;
    readonly outcome: string;
  },
): void {
  state.deps.log?.(lifecycleLineOf({ ...entry, generation: state.lifecycle.generation }));
}

/** The invocation a name of it means: the id Desktop knows its call by, or its task's name. */
function lifecycleOfName(state: DrawerState, name: string): TaskLifecycle | undefined {
  return state.lifecycle.byFace.get(name) ?? state.lifecycle.byAlias.get(name);
}

function lifecycleOfRow(state: DrawerState, rowId: string): TaskLifecycle | undefined {
  return state.lifecycle.byRow.get(rowId);
}

/** The id Desktop knows the newest invocation of an ACP call id by; the call id itself when none began. */
function faceOf(state: DrawerState, callId: string): string {
  return state.lifecycle.byCall.get(callId)?.faceId ?? callId;
}

function moveLifecycle(record: TaskLifecycle, event: LifecycleEvent): boolean {
  const next = nextPhaseOf(record.phase, event);
  const isChanged = next !== record.phase;
  record.phase = next;
  return isChanged;
}

/**
 * The invocation a `tool_call` announces, by the id Desktop knows it by. A call id whose newest invocation has been
 * answered or has ended names a new invocation; while that one is open, the same call said again is the same one.
 */
function openCall(
  state: DrawerState,
  call: { readonly callId: string; readonly update?: JsonRecord | undefined; readonly card: ToolCard },
): string {
  const ledger = state.lifecycle;
  const latest = ledger.byCall.get(call.callId);
  const isLatestOver =
    latest !== undefined && (latest.phase === "ended" || state.settledToolUses.has(latest.faceId));
  if (latest !== undefined && !isLatestOver) {
    return latest.faceId;
  }
  const sequence = (latest?.sequence ?? 0) + 1;
  const faceId = faceIdOf(
    { callId: call.callId, sequence },
    (id: string): boolean => state.seenTools.has(id) || ledger.byFace.has(id),
  );
  const kind = kindOfCall({ name: stringField(call.update, "name") }, call.card.trackedTask);
  const record: TaskLifecycle = {
    generation: ledger.generation,
    callId: call.callId,
    sequence,
    faceId,
    kind,
    scheduleKind: scheduleKindOfCall(call.update ?? {}),
    hasCall: true,
    owner: ownerOfKind(kind),
    phase: "foreground",
    callRowId: undefined,
    taskRowId: undefined,
    alias: undefined,
  };
  ledger.byCall.set(call.callId, record);
  ledger.byFace.set(faceId, record);
  if (sequence > 1) {
    logLifecycle(state, { record, outcome: "call_id_reused" });
  }
  return faceId;
}

function noteRow(
  state: DrawerState,
  name: string,
  row: { readonly rowId: string; readonly isTask: boolean },
): void {
  const record = lifecycleOfName(state, name);
  if (record === undefined) {
    return;
  }
  if (row.isTask) {
    record.taskRowId = row.rowId;
  } else {
    record.callRowId = row.rowId;
  }
  state.lifecycle.byRow.set(row.rowId, record);
  // A command's row is recorded with its connection's witness, so that the row outlives the connection as the
  // command may (`acp-connection-witnesses.adapter.ts`). Ids alone are written; what the row says is not.
  const tracked = state.trackedTasks.get(name);
  if (record.owner === "launch" && tracked !== undefined) {
    state.deps.launchBindings?.noteRow?.({
      rowId: row.rowId,
      toolUseId: name,
      launchName: record.alias ?? name,
      taskType: tracked.taskType,
      isBackgrounded: tracked.isBackgrounded,
      description: tracked.description,
    });
  }
}

/**
 * The ACP call a task name is of, when that is known exactly: by the invocation tied to the name, or by the call the
 * connection's witness recorded it for. Nothing otherwise, whatever calls are open.
 */
function callOfTask(state: DrawerState, name: string): string | undefined {
  const held = state.lifecycle.byAlias.get(name);
  if (held !== undefined) {
    if (held.hasCall) {
      return held.callId;
    }
    return undefined;
  }
  const witnessed = state.deps.launchBindings?.callOf(name);
  if (witnessed !== undefined && witnessed !== "ambiguous" && state.lifecycle.byCall.has(witnessed)) {
    return witnessed;
  }
  return undefined;
}

/** The invocation's other row still shown to Desktop: its task's for its call, its call's for its task. */
function siblingRowOf(state: DrawerState, name: string): string | undefined {
  const record = lifecycleOfName(state, name);
  if (record === undefined || !record.hasCall || record.alias === undefined) {
    return undefined;
  }
  let other = record.alias;
  if (name === record.alias) {
    other = record.faceId;
  }
  if (other !== name && state.trackedTasks.has(other)) {
    return other;
  }
  return undefined;
}

/** A row of the invocation ended: the invocation has ended unless the task `agy` left of it is still shown. */
function noteRowEnded(state: DrawerState, name: string): void {
  const record = lifecycleOfName(state, name);
  if (record === undefined) {
    return;
  }
  const isCallRow = name === record.faceId && name !== record.alias;
  const hasLiveTask = record.alias !== undefined && state.trackedTasks.has(record.alias);
  if (isCallRow && hasLiveTask) {
    return;
  }
  moveLifecycle(record, "ended");
}

/** A call was answered by `agy` with nothing left running of it: an invocation with no row ends here. */
function noteCallOver(state: DrawerState, faceId: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined && record.phase !== "released") {
    moveLifecycle(record, "ended");
  }
}

function noteReleased(state: DrawerState, faceId: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined) {
    moveLifecycle(record, "released");
  }
}

/** The turn was interrupted while the call was open; true when no end of the invocation has been seen. */
function noteInterrupted(state: DrawerState, faceId: string): boolean {
  const record = state.lifecycle.byFace.get(faceId);
  if (record === undefined) {
    return false;
  }
  moveLifecycle(record, "interrupted");
  if (record.phase !== "unconfirmed") {
    return false;
  }
  logLifecycle(state, { record, outcome: "interrupted_exit_unconfirmed" });
  return true;
}

export {
  callOfTask,
  createLifecycleLedger,
  faceOf,
  lifecycleOfName,
  lifecycleOfRow,
  logLifecycle,
  moveLifecycle,
  noteCallOver,
  noteInterrupted,
  noteReleased,
  noteRow,
  noteRowEnded,
  openCall,
  siblingRowOf,
};
