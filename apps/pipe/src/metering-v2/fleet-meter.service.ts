import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { baselineKeyString, type MeterCoreFact, validateMeterFact } from "./fleet-meter.policy.ts";
import type {
  BaselineKey,
  FleetMeterConsumer,
  FleetMeterOptions,
  MeterRejection,
  MeterSnapshot,
  MeterUsageRecord,
  SeatOwnerBinding,
} from "./fleet-meter.types.ts";
import { applyPrompt, applyUsage, deltaOf } from "./fleet-meter-attempt.service.ts";
import { MeterOwnershipTable, turnKey, UNASSIGNED_OWNER } from "./fleet-meter-ownership.service.ts";

class FleetMeterState implements FleetMeterConsumer {
  catalog: AdapterCatalog;
  activeOwner: SeatOwnerBinding | undefined;
  readonly baselineMode: "observe-first" | "zero";
  generation = 0;
  readonly ownership = new MeterOwnershipTable();
  readonly baselines = new Map<string, number>();
  readonly seenFacts = new Set<string>();
  readonly seenMeasurements = new Set<string>();
  readonly records: MeterUsageRecord[] = [];
  readonly rejections: MeterRejection[] = [];

  constructor(options: FleetMeterOptions) {
    this.catalog = options.catalog;
    this.activeOwner = options.initialOwner;
    this.baselineMode = options.baselineMode ?? "observe-first";
  }

  setActiveOwner(binding: SeatOwnerBinding | undefined): void {
    this.activeOwner = binding;
  }

  updateCatalog(catalog: AdapterCatalog): void {
    this.catalog = catalog;
  }

  seedBaseline(key: BaselineKey, value: number): void {
    if (Number.isFinite(value) && value >= 0) {
      this.baselines.set(baselineKeyString(key), value);
    }
  }

  recordTurnEntry(fact: AdapterFact): SeatOwnerBinding | undefined {
    const validated = validateMeterFact(fact, this.catalog);
    if (!validated.ok) {
      return undefined;
    }
    return this.ownership.bindEntry(validated.fact, this.activeOwner);
  }

  applyTurnFact(fact: Extract<MeterCoreFact, { readonly name: "input" | "turnOpened" | "turnEnded" }>): void {
    if (fact.name === "input") {
      this.ownership.bindEntry(fact, this.activeOwner);
      return;
    }
    if (fact.name === "turnOpened") {
      this.ownership.bindTurnEntry(fact, this.activeOwner);
      return;
    }
    const key = turnKey(fact.generation, fact.payload.turn);
    const binding =
      this.ownership.turnBindings.get(key) ?? this.ownership.resolveParent(fact.parents) ?? UNASSIGNED_OWNER;
    this.ownership.bindTurn(key, binding);
    this.ownership.factBindings.set(fact.id, binding);
    this.ownership.ensureAttempt(binding).turnsEnded += 1;
  }

  applyPromptFact(
    fact: Extract<MeterCoreFact, { readonly name: "promptOpened" | "promptSettled" }>,
    at: number,
  ): void {
    if (fact.name === "promptOpened") {
      const binding = this.ownership.resolveParent(fact.parents) ?? this.activeOwner ?? UNASSIGNED_OWNER;
      this.ownership.factBindings.set(fact.id, binding);
      this.ownership.promptBindings.set(fact.payload.prompt, { attempt: binding, kind: fact.payload.kind });
      applyPrompt(this.ownership.ensureAttempt(binding), fact, at);
      return;
    }
    const tracked = this.ownership.promptBindings.get(fact.payload.prompt);
    this.ownership.promptBindings.delete(fact.payload.prompt);
    const binding = tracked?.attempt ?? this.ownership.resolveParent(fact.parents) ?? UNASSIGNED_OWNER;
    this.ownership.factBindings.set(fact.id, binding);
    applyPrompt(this.ownership.ensureAttempt(binding), fact, at);
  }

  pushUsageRecord(
    fact: Extract<MeterCoreFact, { readonly name: "usage" }>,
    binding: SeatOwnerBinding,
    delta: number,
  ): void {
    const { quantity, unit, scope, mode, measurement, provenance } = fact.payload;
    this.records.push({
      measurementId: fact.id,
      attemptId: binding.attemptId,
      owner: binding.owner,
      ...(binding.workId !== undefined && { workId: binding.workId }),
      generation: fact.generation,
      scope,
      measurement,
      mode,
      unit,
      quantity,
      delta,
      provenance,
    });
  }

  applyUsageFact(fact: Extract<MeterCoreFact, { readonly name: "usage" }>): void {
    if (this.seenMeasurements.has(fact.id)) {
      return;
    }
    this.seenMeasurements.add(fact.id);
    // Advance cumulative baselines in observation order, even if entry is pending.
    const delta = deltaOf(this.baselines, fact, this.baselineMode);
    const { scope } = fact.payload;
    const apply = (owner: SeatOwnerBinding): void => this.accountUsage(fact, owner, delta);
    if (!this.ownership.defer(fact, apply)) {
      apply(
        this.ownership.resolveParent(fact.parents) ??
          this.ownership.turnBindings.get(turnKey(fact.generation, scope)) ??
          this.activeOwner ??
          UNASSIGNED_OWNER,
      );
    }
  }

  accountUsage(
    fact: Extract<MeterCoreFact, { readonly name: "usage" }>,
    binding: SeatOwnerBinding,
    delta: number,
  ): void {
    this.ownership.factBindings.set(fact.id, binding);
    applyUsage(this.ownership.ensureAttempt(binding), fact, delta);
    this.pushUsageRecord(fact, binding, delta);
  }

  replaced(generation: number, at: number): void {
    if (generation <= this.generation) {
      return;
    }
    this.generation = generation;
    for (const key of this.ownership.waitingTurns.keys()) {
      this.ownership.bindTurn(key, UNASSIGNED_OWNER);
    }
    this.ownership.leaveProgram(at);
  }

  consumeFact(fact: AdapterFact, at: number): boolean {
    if (this.seenFacts.has(fact.id)) {
      return false;
    }
    const validated = validateMeterFact(fact, this.catalog);
    if (!validated.ok) {
      this.rejections.push({ factId: fact.id, name: fact.name, reason: validated.reason });
      return false;
    }
    this.seenFacts.add(fact.id);
    this.replaced(fact.generation, at);
    const core = validated.fact;
    if (core.name === "input" || core.name === "turnOpened" || core.name === "turnEnded") {
      this.applyTurnFact(core);
    } else if (core.name === "promptOpened" || core.name === "promptSettled") {
      if (!this.ownership.defer(core, () => this.applyPromptFact(core, at))) {
        this.applyPromptFact(core, at);
      }
    } else {
      this.applyUsageFact(core);
    }
    return true;
  }

  snapshot(at?: number): MeterSnapshot {
    return {
      activeOwner: this.activeOwner,
      generation: this.generation,
      attempts: this.ownership.snapshotAttempts(at),
      records: [...this.records],
      rejections: [...this.rejections],
    };
  }
}

function createFleetMeterConsumer(options: FleetMeterOptions): FleetMeterConsumer {
  return new FleetMeterState(options);
}

export { createFleetMeterConsumer };
