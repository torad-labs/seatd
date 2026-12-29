import type { MeterCoreFact } from "./fleet-meter.policy.ts";
import type { SeatOwnerBinding } from "./fleet-meter.types.ts";

type DeferredAccounting = Map<string, (binding: SeatOwnerBinding) => void>;

const UNASSIGNED_OWNER: SeatOwnerBinding = { attemptId: "unassigned", owner: "unassigned" };

/** What a map keeps a turn or an input under: another program may name its own the same. */
function keyIn(generation: number, id: string): string {
  return `${generation}:${id}`;
}

class MeterOwnershipTable {
  readonly turnBindings = new Map<string, SeatOwnerBinding>();
  readonly waitingTurns = new Map<string, DeferredAccounting>();
  readonly waitingFacts = new Map<string, DeferredAccounting>();
  readonly openerToTurn = new Map<string, string>();
  readonly inputBindings = new Map<string, SeatOwnerBinding>();
  readonly factBindings = new Map<string, SeatOwnerBinding>();
  readonly promptBindings = new Map<string, SeatOwnerBinding>();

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
  // charging the owner who happened to dispatch it.
  defer(fact: MeterCoreFact, apply: (binding: SeatOwnerBinding) => void): boolean {
    let pending: DeferredAccounting | undefined;
    for (const parent of fact.parents) {
      pending = this.waitingFacts.get(parent);
      if (pending !== undefined) {
        break;
      }
    }
    if (fact.name === "usage") {
      pending ??= this.waitingTurns.get(keyIn(fact.generation, fact.payload.scope));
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
    const inputKey = keyIn(generation, payload.input);
    const turn = payload.turn ?? this.openerToTurn.get(inputKey);
    let key: string | undefined;
    let priorTurn: SeatOwnerBinding | undefined;
    if (turn !== undefined) {
      key = keyIn(generation, turn);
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
    const key = keyIn(core.generation, turn);
    let binding = this.turnBindings.get(key);
    if (opener !== null) {
      const inputKey = keyIn(core.generation, opener);
      this.openerToTurn.set(inputKey, turn);
      binding ??= this.inputBindings.get(inputKey);
      if (binding === undefined) {
        // The opening charges nothing itself, but bindTurn gives every fact held here its owner.
        const pending: DeferredAccounting = new Map([[core.id, (): void => undefined]]);
        this.waitingFacts.set(core.id, pending);
        this.waitingTurns.set(key, pending);
        return;
      }
    }
    binding ??= activeOwner ?? this.resolveParent(core.parents) ?? UNASSIGNED_OWNER;
    this.bindTurn(key, binding);
    this.factBindings.set(core.id, binding);
  }

  bindEntry(core: MeterCoreFact, activeOwner: SeatOwnerBinding | undefined): SeatOwnerBinding | undefined {
    if (core.name === "input") {
      return this.bindInputEntry(core, activeOwner);
    }
    // A self-started turn has no later input entry. Capture ownership now.
    if (core.name === "turnOpened" && core.payload.opener === null) {
      const key = keyIn(core.generation, core.payload.turn);
      const binding =
        this.turnBindings.get(key) ?? activeOwner ?? this.resolveParent(core.parents) ?? UNASSIGNED_OWNER;
      this.bindTurn(key, binding);
      this.factBindings.set(core.id, binding);
      return binding;
    }
    return undefined;
  }
}

export { keyIn, MeterOwnershipTable, UNASSIGNED_OWNER };
