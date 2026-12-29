import type { CheckObjective } from "./program.types.ts";
import { named } from "./requirements.policy.ts";
import { isRecord, text } from "./schema.policy.ts";

interface Ticket {
  readonly id: string;
  readonly provider: string;
  readonly revision: string;
  readonly client: string;
}

interface Service {
  readonly id: string;
  readonly revision: string;
  /** How many slots the service works on at once. */
  readonly capacity: number;
  /**
   * How many more the service is handed at once. It bounds no batch: slots beyond it wait in the stored
   * batch and take a place as one comes free.
   */
  readonly queue: number;
}

interface Item {
  readonly id: string;
  readonly subject: string;
}

interface Completion {
  readonly maxReplacements?: number;
  readonly minimumSuccesses?: number;
  readonly stopAfterSuccesses?: number;
  readonly shouldPreemptOnStop?: boolean;
}

interface Batch {
  readonly completion?: Completion;
  readonly version: 1;
  readonly slots: readonly Item[];
  readonly capacity: number;
  readonly maxActions: number;
  readonly service?: Service;
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error(`Expected batch fields from: ${allowed.join(", ")}`);
  }
}

function count(value: unknown, minimum = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function serviceFor(value: unknown): Service {
  fields(value, ["id", "revision", "capacity", "queue"]);
  const { id, revision, capacity, queue } = value;
  if (!(named(id) && text(revision) && count(capacity) && count(queue, 0))) {
    throw new Error("Expected a named service, pinned revision and bounded capacity and queue");
  }
  if (!Number.isSafeInteger(capacity + queue)) {
    throw new Error("Service client budget overflow");
  }
  return { id, revision, capacity, queue };
}

// Match the run identifiers accepted by the program host, including numeric slot keys.
const itemKey = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/u;

function worklist(value: unknown): Item[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Expected a nonempty batch worklist");
  }
  const ids = new Set<string>();
  const slots: Item[] = [];
  for (const slot of value) {
    fields(slot, ["id", "subject"]);
    const { id, subject } = slot;
    if (!(typeof id === "string" && itemKey.test(id) && typeof subject === "string")) {
      throw new Error("Expected a slot identity and string subject");
    }
    if (ids.has(id)) {
      throw new Error(`Duplicate batch slot: ${id}`);
    }
    ids.add(id);
    slots.push({ id, subject });
  }
  return slots;
}

function requests(objective: CheckObjective): number {
  return objective.contract?.limit ?? objective.criterion?.limit ?? 1;
}

function completionFor(value: unknown, objective: CheckObjective): Completion {
  fields(value, ["maxReplacements", "minimumSuccesses", "stopAfterSuccesses", "shouldPreemptOnStop"]);
  const { maxReplacements, minimumSuccesses, stopAfterSuccesses, shouldPreemptOnStop } = value;
  if (maxReplacements !== undefined && !count(maxReplacements, 0)) {
    throw new Error("Expected a finite replacement allowance");
  }
  if (minimumSuccesses !== undefined && !count(minimumSuccesses, 0)) {
    throw new Error("Expected a finite success minimum");
  }
  if (stopAfterSuccesses !== undefined && (!count(stopAfterSuccesses) || objective.contract?.members)) {
    throw new Error("Early stop requires a positive target and no mandatory member list");
  }
  if (shouldPreemptOnStop !== undefined && typeof shouldPreemptOnStop !== "boolean") {
    throw new Error("Expected a boolean shouldPreemptOnStop");
  }
  if (shouldPreemptOnStop === true && stopAfterSuccesses === undefined) {
    throw new Error("Preemptive early stop requires stopAfterSuccesses");
  }
  return {
    ...(maxReplacements !== undefined && { maxReplacements }),
    ...(minimumSuccesses !== undefined && { minimumSuccesses }),
    ...(stopAfterSuccesses !== undefined && { stopAfterSuccesses }),
    ...(shouldPreemptOnStop !== undefined && { shouldPreemptOnStop }),
  };
}

function batchSlots(value: unknown, completion: Completion | undefined, budget: number): readonly Item[] {
  if (completion && Array.isArray(value) && value.length === 0) {
    return [];
  }
  if (budget === 0) {
    throw new Error("Expected batch version 1 with finite capacity and action budget");
  }
  return worklist(value);
}

/** Each slot owns its own counters, including settlement even after an exhausted request budget. */
function manifest(objective: CheckObjective, value: unknown): Batch {
  fields(value, ["version", "slots", "capacity", "maxActions", "service", "completion"]);
  const { version, capacity, maxActions } = value;
  let completion: Completion | undefined;
  if (Object.hasOwn(value, "completion")) {
    completion = completionFor(value.completion, objective);
  }
  if (!(version === 1 && count(capacity) && count(maxActions, 0))) {
    throw new Error("Expected batch version 1 with finite capacity and action budget");
  }
  const slots = batchSlots(value.slots, completion, maxActions);
  const members = objective.contract?.members;
  if (
    members &&
    (slots.length !== members.length ||
      slots.some((slot, index) => slot.id !== members[index]?.id || slot.subject !== members[index]?.subject))
  ) {
    throw new Error("Batch membership differs from the admitted objective");
  }
  const attempts = slots.length + (completion?.maxReplacements ?? 0);
  const total = attempts * (requests(objective) + (objective.duties?.length ?? 0));
  if (!Number.isSafeInteger(total) || total > maxActions) {
    throw new Error(`Batch needs ${total} actions including settlement`);
  }
  const batch: Batch = { version, slots, capacity, maxActions, ...(completion && { completion }) };
  if (!Object.hasOwn(value, "service")) {
    return batch;
  }
  return { ...batch, service: serviceFor(value.service) };
}

export type { Batch, Ticket };
export { manifest, requests, worklist };
