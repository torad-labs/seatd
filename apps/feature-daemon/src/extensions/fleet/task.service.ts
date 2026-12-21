import type { FleetRequest, FleetTask } from "@seatd/protocol/fleet";
import { fleetCheckVerifier, matchesFleetArtifact } from "@seatd/protocol/fleet-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { isClaimed, nextTaskState } from "./task.machine.ts";
import { BUDGET_EXHAUSTED, credit, elapsed, type Usage } from "./task-accounting.policy.ts";
import { releaseDependents, schedule } from "./task-scheduling.service.ts";
import type { TaskStore } from "./task-store.port.ts";

type Mutation = Exclude<
  FleetRequest,
  { action: "snapshot" | "watch" | "show" | "dispatch" | "check-failed" }
>;
type Assignment = Extract<Mutation, { action: "assign" }>;
type Update = Exclude<Mutation, Assignment>;
type Change = Result<FleetTask, string>;
interface Input {
  readonly request: Mutation;
  readonly seatId: string | undefined;
  readonly now: number;
  readonly bundle?: string;
}

const CAPACITY = 64;

function isReplay(task: FleetTask, request: Assignment, seatId: string): boolean {
  const required = request.dependsOn ?? [];
  return (
    task.attempt === 1 &&
    task.seatId === seatId &&
    task.seat === request.seat &&
    task.goal === request.goal &&
    task.criteria === request.criteria &&
    task.parent === request.parent &&
    task.budgetTokens === request.budgetTokens &&
    task.dependsOn.length === required.length &&
    task.dependsOn.every((id, index) => id === required[index])
  );
}

function assign(store: TaskStore, request: Assignment, input: Input): Change {
  const { seatId, now } = input;
  if (seatId === undefined) {
    return err("assignment requires a live seat");
  }
  const existing = store.get(request.id);
  if (existing !== undefined) {
    if (!existing.isArchived && isReplay(existing.task, request, seatId)) {
      return ok(elapsed(existing.task, now));
    }
    return err("task id is already in use");
  }
  const slot = store.slot(request.id);
  if (slot !== input.bundle) {
    return err("task requires its fleet reservation");
  }
  if (store.list().length + store.reserved() - Number(slot !== undefined) >= CAPACITY) {
    return err("fleet is full; archive a closed task first");
  }
  if (store.active(seatId) !== undefined) {
    return err("seat already has an active task");
  }
  if (request.parent !== undefined && store.get(request.parent) === undefined) {
    return err("unknown parent task");
  }
  const dependsOn = request.dependsOn ?? [];
  const claim = schedule(store, dependsOn);
  if (!claim.ok) {
    return claim;
  }
  const { action: _action, ...assignment } = request;
  const task: FleetTask = {
    ...assignment,
    dependsOn,
    seatId,
    ...claim.value,
    attempt: 1,
    createdAt: now,
    updatedAt: now,
    workingMs: 0,
    blockedMs: 0,
    corrections: 0,
  };
  store.save(task, "claimed");
  return ok(task);
}

function retry(store: TaskStore, task: FleetTask, seat: string, input: Input): Change {
  const { seatId, now } = input;
  if (seatId === undefined) {
    return err("retry requires a live seat");
  }
  if (store.active(seatId) !== undefined) {
    return err("seat already has an active task");
  }
  const claim = schedule(store, task.dependsOn);
  if (!claim.ok) {
    return claim;
  }
  // The caller established that the old generation is gone. Freeze its time and outcome before
  // making the new claim. A failed or cancelled attempt keeps the original end timestamp.
  let previous = task;
  if (isClaimed(task.state)) {
    const { pendingOn: _pendingOn, ...timed } = elapsed(task, now);
    previous = { ...timed, state: "cancelled", updatedAt: now };
  }
  store.save(previous, "archived");
  const { artifact: _artifact, reason: _reason, ...base } = previous;
  // Keep cumulative time and spend against the same task budget across corrections.
  const next: FleetTask = {
    ...base,
    seat,
    seatId,
    attempt: task.attempt + 1,
    ...claim.value,
    corrections: task.corrections + 1,
    updatedAt: now,
  };
  store.save(next, "claimed");
  return ok(next);
}

function needsOwner(request: Update, task: FleetTask, seatId: string | undefined): boolean {
  switch (request.action) {
    case "work":
    case "block":
    case "report":
      return true;
    case "fail":
      // Only the manager can reject a report when its worker is offline.
      return seatId !== undefined || task.artifact === undefined;
    default:
      return false;
  }
}

function labels(request: Update): Pick<FleetTask, "artifact" | "reason" | "verifier" | "check"> {
  switch (request.action) {
    case "block":
    case "fail":
      return { reason: request.reason };
    case "report":
      return { artifact: request.artifact };
    case "verify":
      return { verifier: request.verifier, ...(request.check !== undefined && { check: request.check }) };
    default:
      return {};
  }
}

function replay(store: TaskStore, task: FleetTask, fields: ReturnType<typeof labels>): Change {
  if (fields.check !== undefined) {
    if (task.check === undefined) {
      // Supplement a manual attestation without replacing it or releasing dependents again.
      const checked = { ...task, check: fields.check };
      store.save(checked, "visible");
      return ok(checked);
    }
    if (
      task.check.commit !== fields.check.commit ||
      task.check.digest !== fields.check.digest ||
      task.check.program !== fields.check.program
    ) {
      return err("attempt already has different check evidence");
    }
    return ok(task);
  }
  if (fields.artifact !== undefined && fields.artifact !== task.artifact) {
    return err("attempt already reported a different artifact");
  }
  if (fields.reason !== task.reason || fields.verifier !== task.verifier) {
    return err("attempt already has a different outcome");
  }
  return ok(task);
}

type Amendment = Extract<Update, { action: "approve-budget" }>;

// Raising the budget does not restart the state clock.
function amend(task: FleetTask, request: Amendment): Change {
  const { budgetTokens } = request;
  if (task.budgetTokens === undefined || budgetTokens <= Math.max(task.budgetTokens, task.tokens ?? 0)) {
    return err("approval must increase an existing budget above total spend");
  }
  return ok({ ...task, budgetTokens });
}

function change(store: TaskStore, input: Input): Change {
  const { request } = input;
  if (request.action === "assign") {
    return assign(store, request, input);
  }
  const current = store.get(request.id);
  if (current === undefined || current.task.attempt !== request.attempt) {
    return err("unknown task or stale attempt");
  }
  const { task, isArchived } = current;
  if (isArchived && request.action !== "archive") {
    return err("task is archived");
  }
  if (request.action === "approve-budget") {
    const next = amend(task, request);
    if (!next.ok) {
      return next;
    }
    if (next.value !== task) {
      saveVisible(store, next.value);
    }
    return ok(elapsed(next.value, input.now));
  }
  return transition(store, task, request, input);
}

type Step = Exclude<Update, Amendment>;
function transition(store: TaskStore, task: FleetTask, request: Step, input: Input): Change {
  if (needsOwner(request, task, input.seatId) && task.seatId !== input.seatId) {
    return err("task belongs to a different seat generation");
  }
  if (
    (request.action === "work" || request.action === "retry") &&
    task.budgetTokens !== undefined &&
    (task.tokens ?? 0) >= task.budgetTokens
  ) {
    return err(BUDGET_EXHAUSTED);
  }
  const state = nextTaskState(task.state, request.action);
  if (state === undefined) {
    return err(`cannot ${request.action} a ${task.state} task`);
  }
  if (request.action === "retry") {
    return retry(store, task, request.seat, input);
  }
  if (request.action === "archive") {
    store.save(task, "archived");
    return ok(task);
  }
  const fields = labels(request);
  if (
    fields.check !== undefined &&
    (!matchesFleetArtifact(fields.check, task.artifact) ||
      fields.verifier !== fleetCheckVerifier(fields.check))
  ) {
    return err("check evidence does not match the reported commit or verifier");
  }
  const timed = elapsed(task, input.now);
  if (task.state === state) {
    return replay(store, timed, fields);
  }
  const { reason: _reason, pendingOn: _pendingOn, ...base } = timed;
  const next: FleetTask = {
    ...base,
    ...fields,
    state,
    updatedAt: Math.max(task.updatedAt, input.now),
  };
  saveVisible(store, next);
  if (state === "verified") {
    releaseDependents(store, next);
  }
  return ok(next);
}

function saveVisible(store: TaskStore, task: FleetTask): void {
  if (isClaimed(task.state)) {
    store.save(task, "claimed");
  } else {
    store.save(task, "visible");
  }
}

type Attempt = Pick<FleetTask, "id" | "attempt">;

interface TaskManager {
  list(now: number): readonly FleetTask[];
  change(input: Input): Change;
  accountAttempt(key: Attempt, delta: Usage): void;
}

export { CAPACITY, type Mutation };
export function createTaskManager(store: TaskStore): TaskManager {
  return {
    list: (now: number): readonly FleetTask[] => store.list().map((task) => elapsed(task, now)),
    change: (input: Input): Change => store.transaction(() => change(store, input)),
    accountAttempt: ({ id, attempt }: Attempt, delta: Usage): void => {
      store.transaction(() => {
        // Every retry carries the same task's cumulative budget. A late turn affects
        // that attempt and its successors, never a different task claimed by this seat.
        let record = store.get(id, attempt);
        while (record !== undefined) {
          const next = credit(record.task, delta);
          if (!record.isArchived) {
            saveVisible(store, next);
            return;
          }
          store.save(next, "archived");
          record = store.get(id, next.attempt + 1);
        }
      });
    },
  };
}
