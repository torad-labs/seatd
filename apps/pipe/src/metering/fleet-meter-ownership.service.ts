import type { MeterCoreFact } from "./fleet-meter.policy.ts";
import type { AttemptMeterTotals, SeatOwnerBinding } from "./fleet-meter.types.ts";
import {
  attemptTotals,
  leaveProgram,
  type MutableAttempt,
  newAttempt,
} from "./fleet-meter-attempt.service.ts";

type DeferredAccounting = Map<string, (binding: SeatOwnerBinding) => void>;

const UNASSIGNED_OWNER: SeatOwnerBinding = { attemptId: "unassigned", owner: "unassigned" };

function turnKey(generation: number, turn: string): string {
  return `${generation}:${turn}`;
}

function openerKey(generation: number, opener: string): string {
  return `${generation}:${opener}`;
}

class MeterOwnershipTable {
  readonly attempts = new Map<string, MutableAttempt>();
  readonly turnBindings = new Map<string, SeatOwnerBinding>();
  readonly waitingTurns = new Map<string, DeferredAccounting>();
  readonly waitingFacts = new Map<string, DeferredAccounting>();
  readonly openerToTurn = new Map<string, string>();
  readonly inputBindings = new Map<string, SeatOwnerBinding>();
  readonly factBindings = new Map<string, SeatOwnerBinding>();
  readonly promptBindings = new Map<
    string,
    { readonly attempt: SeatOwnerBinding; readonly kind: "permission" | "question" }
  >();

  ensureAttempt(binding: SeatOwnerBinding): MutableAttempt {
    const existing = this.attempts.get(binding.attemptId);
    if (existing !== undefined) {
      return existing;
    }
    const created = newAttempt(binding);
    this.attempts.set(binding.attemptId, created);
    return created;
  }

  resolveParent(parents: readonly string[]): SeatOwnerBinding | undefined {
    for (const parentId of parents) {
      const bound = this.factBindings.get(parentId);
      if (bound !== undefined) {
        return bound;
      }
    }
    return undefined;
  }

  // Dispatch is not entry. Hold the opening and its dependents together, without
  // exposing an attempt or charging the owner who happened to dispatch it.
  defer(fact: MeterCoreFact, apply: (binding: SeatOwnerBinding) => void): boolean {
    let pending: DeferredAccounting | undefined;
    for (const parent of fact.parents) {
      pending = this.waitingFacts.get(parent);
      if (pending !== undefined) {
        break;
      }
    }
    if (fact.name === "usage") {
      pending ??= this.waitingTurns.get(turnKey(fact.generation, fact.payload.scope));
    }
    if (pending === undefined) {
      return false;
    }
    this.waitingFacts.set(fact.id, pending);
    pending.set(fact.id, apply);
    return true;
  }

  bindTurn(key: string, binding: SeatOwnerBinding): void {
    if (this.turnBindings.has(key)) {
      return;
    }
    this.turnBindings.set(key, binding);
    const pending = this.waitingTurns.get(key);
    if (pending === undefined) {
      return;
    }
    this.waitingTurns.delete(key);
    for (const [id, apply] of pending) {
      this.waitingFacts.delete(id);
      this.factBindings.set(id, binding);
      apply(binding);
    }
  }

  bindInputEntry(
    core: Extract<MeterCoreFact, { readonly name: "input" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): SeatOwnerBinding | undefined {
    if (core.payload.status !== "entered" && core.payload.status !== "absorbed") {
      return undefined;
    }
    const { generation, payload } = core;
    const inputKey = openerKey(generation, payload.input);
    const turn = payload.turn ?? this.openerToTurn.get(inputKey);
    let key: string | undefined;
    let priorTurn: SeatOwnerBinding | undefined;
    if (turn !== undefined) {
      key = turnKey(generation, turn);
      priorTurn = this.turnBindings.get(key);
    }
    const binding =
      this.inputBindings.get(inputKey) ??
      priorTurn ??
      activeOwner ??
      this.resolveParent(core.parents) ??
      UNASSIGNED_OWNER;
    this.inputBindings.set(inputKey, binding);
    this.factBindings.set(core.id, binding);
    if (key !== undefined) {
      this.bindTurn(key, binding);
    }
    return binding;
  }

  bindTurnEntry(
    core: Extract<MeterCoreFact, { readonly name: "turnOpened" }>,
    activeOwner: SeatOwnerBinding | undefined,
  ): void {
    const { turn, opener } = core.payload;
    const key = turnKey(core.generation, turn);
    let binding = this.turnBindings.get(key);
    if (opener !== null) {
      const inputKey = openerKey(core.generation, opener);
      this.openerToTurn.set(inputKey, turn);
      binding ??= this.inputBindings.get(inputKey);
      if (binding === undefined) {
        const pending: DeferredAccounting = new Map();
        pending.set(core.id, (owner) => {
          this.ensureAttempt(owner).turnsOpened += 1;
        });
        this.waitingFacts.set(core.id, pending);
        this.waitingTurns.set(key, pending);
        return;
      }
    }
    binding ??= activeOwner ?? this.resolveParent(core.parents) ?? UNASSIGNED_OWNER;
    this.bindTurn(key, binding);
    this.factBindings.set(core.id, binding);
    this.ensureAttempt(binding).turnsOpened += 1;
  }

  bindEntry(core: MeterCoreFact, activeOwner: SeatOwnerBinding | undefined): SeatOwnerBinding | undefined {
    if (core.name === "input") {
      return this.bindInputEntry(core, activeOwner);
    }
    // A self-started turn has no later input entry. Capture ownership now;
    // only consumeFact counts the opening, even if observation is repeated.
    if (core.name === "turnOpened" && core.payload.opener === null) {
      const key = turnKey(core.generation, core.payload.turn);
      const binding =
        this.turnBindings.get(key) ?? activeOwner ?? this.resolveParent(core.parents) ?? UNASSIGNED_OWNER;
      this.bindTurn(key, binding);
      this.factBindings.set(core.id, binding);
      return binding;
    }
    return undefined;
  }

  /** Closes what the program that ran asked, and forgets the size of its window. */
  leaveProgram(at: number): void {
    for (const attempt of this.attempts.values()) {
      leaveProgram(attempt, at);
    }
    this.promptBindings.clear();
  }

  snapshotAttempts(at: number | undefined): Readonly<Record<string, AttemptMeterTotals>> {
    const entries: [string, AttemptMeterTotals][] = [];
    for (const [id, attempt] of this.attempts) {
      entries.push([id, attemptTotals(attempt, at)]);
    }
    return Object.fromEntries(entries);
  }
}

export { MeterOwnershipTable, turnKey, UNASSIGNED_OWNER };
