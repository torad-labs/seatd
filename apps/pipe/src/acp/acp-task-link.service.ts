import { launchHolderOf } from "./acp-task-launch.service.ts";
import { aliasVerdictOf } from "./acp-task-lifecycle.policy.ts";
import { logLifecycle, moveLifecycle } from "./acp-task-lifecycle.service.ts";
import type { ControlOwner, LifecycleKind, TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";

/*
 * Ties a task begun outside its own card to the invocation it is of (`acp-task-lifecycle.types.ts`). A task is tied
 * to its call by the call's own result, or by what the connection's launch witness recorded when `agy` asked its
 * hook. A tie that cannot be made exactly is not made: the task is then known by its own name alone, or, when its
 * name came in a call's result and may not be that call's, is not shown at all.
 *
 * What the witness recorded for a name is one invocation's, not a call id's: the id may have been used again since.
 * While the invocation that holds the launch recorded with the name has not ended, the name is that invocation's
 * (`launchHolderOf`), and is tied to no other use of its id.
 */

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
  if (seen !== undefined) {
    return { record: seen, isWitnessHeld: true };
  }
  // The witnessed call is none this drawer drew (a call read from the transcript has an id of the drawer's own).
  return claimed && { record: claimed, isWitnessHeld: false };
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
  const witnessed = state.deps.launchBindings?.callOf(task.name);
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
    logLifecycle(state, { record, outcome: `task_refused_${verdict.reason}` });
    if (task.isOwnResult) {
      return undefined;
    }
    return untiedRecord(state, task, witnessed);
  }
  if (verdict.kind === "adopt" && holder?.taskRowId !== undefined) {
    record.taskRowId = holder.taskRowId;
    state.lifecycle.byRow.set(holder.taskRowId, record);
  }
  tieAlias(state, record, task.name);
  return record;
}

export type { ExternalTaskLink };
export { linkExternalTask };
