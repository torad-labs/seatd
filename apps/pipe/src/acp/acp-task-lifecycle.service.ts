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
import type {
  LifecycleEvent,
  LifecycleLedger,
  TaskLifecycle,
  TurnEnding,
} from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * The ledger of a connection's invocations (`acp-task-lifecycle.types.ts`), kept by the turn drawer: a record begins
 * with a call, takes the task `agy` leaves of it (`acp-task-link.service.ts`), and ends once. What is decided of an
 * invocation is said in the log by ids alone.
 */

/** The ledger of one connection, named in the log by that connection's own generation (`AgyConnection.generation`). */
function createLifecycleLedger(generation: string | undefined): LifecycleLedger {
  return {
    generation,
    byCall: new Map(),
    byFace: new Map(),
    byAlias: new Map(),
    byRow: new Map(),
    byLaunch: new Map(),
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

/** The id Desktop knows the newest invocation of a call id by; the call id itself when none began. */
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
    isTurnOver: false,
    leave: undefined,
    launch: undefined,
  };
  ledger.byCall.set(call.callId, record);
  ledger.byFace.set(faceId, record);
  if (sequence > 1) {
    logLifecycle(state, { record, outcome: "call_id_reused" });
  }
  return faceId;
}

/**
 * The call a task name is of, when that is known exactly: by the invocation tied to the name, or by the call the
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
  if (witnessed === undefined || witnessed === "ambiguous" || witnessed === "unreadable") {
    return undefined;
  }
  if (state.lifecycle.byCall.has(witnessed)) {
    return witnessed;
  }
  return undefined;
}

/** An alias can be adopted. Both its present name and its tracked Desktop row must still be this invocation's. */
function isOwnRow(state: DrawerState, record: TaskLifecycle, name: string): boolean {
  const tracked = state.trackedTasks.get(name);
  return (
    tracked !== undefined &&
    lifecycleOfRow(state, tracked.rowId) === record &&
    lifecycleOfName(state, name) === record
  );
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
  if (other !== name && isOwnRow(state, record, other)) {
    return other;
  }
  return undefined;
}

type TaskOutcome = "completed" | "failed" | "stopped";

/**
 * How a task is told to have ended. `unreported` is a task seen gone with no one left to say how it ended: a terminal
 * status would be a claim of that, so its row is told that it no longer runs and leaves the list of running rows.
 */
type TaskEnd = TaskOutcome | "unreported";

interface ExternalTaskCompletion {
  readonly status: TaskEnd;
  readonly summary: string;
  readonly shouldRetire?: boolean | undefined;
}

/** A stop was seen to end the row's command, under the row itself or the other row of its invocation. */
function isRowStopped(state: DrawerState, taskId: string): boolean {
  const row = state.trackedTasks.get(taskId);
  const sibling = state.trackedTasks.get(siblingRowOf(state, taskId) ?? "");
  return row?.isStopped === true || sibling?.isStopped === true;
}

/** A stop of this session signalled the launch the invocation still has. */
function isSignalled(record: TaskLifecycle | undefined): record is TaskLifecycle {
  return record?.signalledLaunch !== undefined && record.launch === record.signalledLaunch;
}

/**
 * Whether a failure `agy` reports of the row is not yet the row's end (`confirmedEnd`): a stop signalled its command
 * and nothing has seen the command gone. The row stays, so its call's result is told before the row is listed again.
 */
function isFailureWithheld(state: DrawerState, taskId: string): boolean {
  return isSignalled(lifecycleOfName(state, taskId)) && !isRowStopped(state, taskId);
}

/**
 * How a row ends, or nothing while the command may still be running. A row whose command a stop was seen to end reads
 * stopped. For a launch a stop of this session signalled, a failure `agy` reports is what the signal did, at once or
 * after the stop sees the group gone: the row stays listed until the stop's own watch sees the group gone, which it
 * does even after the turn closes, and then reads stopped. That failure is kept on the rows' records, so that it is told
 * so even when the connection is lost before the group is seen gone (`recordStopOf`). A success `agy` reports is the command's own: it finished
 * before the signal took effect, and its row reads completed.
 */
function confirmedEnd(
  state: DrawerState,
  taskId: string,
  end: ExternalTaskCompletion,
): ExternalTaskCompletion | undefined {
  const row = state.trackedTasks.get(taskId);
  const isStopped = isRowStopped(state, taskId);
  const record = lifecycleOfName(state, taskId);
  if (isSignalled(record)) {
    if (isStopped || end.status === "unreported") {
      return { ...end, status: "stopped" };
    }
    if (end.status === "failed") {
      moveLifecycle(record, "interrupted");
      record.isFailedAfterStop = true;
      return undefined;
    }
  }
  const isCancelPending = row?.isStopPending === true && row.taskType === "local_agent";
  if (isStopped || (isCancelPending && end.status !== "completed")) {
    return { ...end, status: "stopped" };
  }
  return end;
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

/**
 * `agy` asks Desktop's leave to run the call, through the card Desktop is shown for it: only a call whose card is
 * open in the turn shown waits on Desktop. A call `agy` was already told it may run, or said is running, is not held
 * again: it may have run since.
 */
function noteLeaveAsked(state: DrawerState, faceId: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined && record.leave !== "given" && state.unansweredToolUses.has(faceId)) {
    record.leave = "asked";
  }
}

/**
 * `agy` was told it may not run the call: Desktop refused its card, the card was withdrawn, or the ask was refused
 * here with no card. Only a call whose card is open in the turn shown is marked, and never one `agy` was already told
 * it may run or said is running: it may have run since. `declined` is what Desktop is shown as the call's result when
 * the person declined it.
 */
function noteLeaveRefused(state: DrawerState, faceId: string, declined?: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined && record.leave !== "given" && state.unansweredToolUses.has(faceId)) {
    record.leave = "refused";
    record.declined = declined;
  }
}

/** `agy` was told it may run the call, or said the call is running: from here the call may be running, for good. */
function noteLeaveGiven(state: DrawerState, faceId: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined) {
    record.leave = "given";
  }
}

/** What `agy` says of a call it is running. */
const RUNNING_STATUS = "in_progress";

/** `agy` said where the call stands: one it says is running waits for no leave of Desktop's, whatever was asked. */
function noteCallStatus(state: DrawerState, faceId: string, status: string | undefined): void {
  if (status === RUNNING_STATUS) {
    noteLeaveGiven(state, faceId);
  }
}

function noteReleased(state: DrawerState, faceId: string): void {
  const record = state.lifecycle.byFace.get(faceId);
  if (record !== undefined) {
    moveLifecycle(record, "released");
  }
}

/** The turn ended while the call was open; true when no end of the invocation has been seen. */
function noteTurnEnded(state: DrawerState, faceId: string, how: TurnEnding): boolean {
  const record = state.lifecycle.byFace.get(faceId);
  if (record === undefined) {
    return false;
  }
  moveLifecycle(record, "interrupted");
  if (record.phase !== "unconfirmed") {
    return false;
  }
  record.unconfirmedBy = how;
  logLifecycle(state, { record, outcome: `${how}_exit_unconfirmed` });
  return true;
}

export type { ExternalTaskCompletion, TaskEnd, TaskOutcome };
export {
  callOfTask,
  confirmedEnd,
  createLifecycleLedger,
  faceOf,
  isFailureWithheld,
  isOwnRow,
  lifecycleOfName,
  lifecycleOfRow,
  logLifecycle,
  moveLifecycle,
  noteCallOver,
  noteCallStatus,
  noteLeaveAsked,
  noteLeaveGiven,
  noteLeaveRefused,
  noteReleased,
  noteRowEnded,
  noteTurnEnded,
  openCall,
  siblingRowOf,
};
