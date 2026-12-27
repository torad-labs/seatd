import { isControlKind } from "@seatd/protocol/pipe-actions";
import type { CheckObjective, Criterion, Duty, EvidencePort } from "./program.types.ts";

const identifier = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;

function reservedAction(name: string): boolean {
  return name === "program.cancel" || isControlKind(name);
}

function named(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

const maxDuties = 64;

function normalize(duty: Duty): Duty {
  const { id, action, after } = duty;
  if (
    !(
      named(id) &&
      named(action) &&
      Array.isArray(after) &&
      after.every(named) &&
      new Set(after).size === after.length
    )
  ) {
    throw new Error(`Invalid settlement dependency: ${id}`);
  }
  return { id, action, after: after.toSorted() };
}

function dependencies(values: readonly string[], known: Set<string>): string[] {
  if (
    !(Array.isArray(values) && values.every((v) => known.has(v)) && new Set(values).size === values.length)
  ) {
    throw new Error("Unknown or repeated evidence dependency");
  }
  return values.toSorted();
}

function eligible(port: EvidencePort, done: ReadonlySet<string>): boolean {
  // The port has its own producer. anyOf can cover it instead, never gate it.
  return port.after.every((key) => done.has(key));
}

function evidence(ports: readonly EvidencePort[]): EvidencePort[] {
  if (!Array.isArray(ports) || ports.length > maxDuties) {
    throw new Error("Evidence budget exceeded");
  }
  const known = new Set<string>(ports.map((p) => p.id));
  if (known.size !== ports.length) {
    throw new Error("Repeated evidence port");
  }
  const result: EvidencePort[] = ports.map(
    ({ id, producer, generation, after, anyOf, event }): EvidencePort => {
      if (!(named(id) && named(producer) && Number.isSafeInteger(generation) && generation > 0)) {
        throw new Error("Expected a named evidence port, producer and generation");
      }
      if (event !== undefined && !named(event)) {
        throw new Error(`${id}: expected a named stream event`);
      }
      const port = {
        id,
        producer,
        generation,
        after: dependencies(after, known),
        ...(event !== undefined && { event }),
      };
      if (anyOf === undefined) {
        return port;
      }
      return { ...port, anyOf: dependencies(anyOf, known) };
    },
  );
  const done = new Set<string>();
  while (done.size < result.length) {
    const next = result.find((p) => !done.has(p.id) && eligible(p, done));
    if (!next) {
      throw new Error(
        `WAIT_CYCLE: Closed evidence wait: ${result
          .filter((p) => !done.has(p.id))
          .map((p) => p.id)
          .join(", ")}`,
      );
    }
    done.add(next.id);
  }
  return result.toSorted((a, b) => {
    if (a.id < b.id) {
      return -1;
    }
    return 1;
  });
}

function certify(criterion: Criterion): Criterion {
  const { fields, limit } = criterion;
  if (
    !Array.isArray(fields) ||
    fields.length === 0 ||
    fields.length > maxDuties ||
    !fields.every(named) ||
    new Set(fields).size !== fields.length
  ) {
    throw new Error("Expected distinct, bounded criteria");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxDuties) {
    throw new Error("Expected a finite assessment limit");
  }
  return { fields: fields.toSorted(), limit };
}

function ordered(objective: CheckObjective, ids: Set<string>): CheckObjective {
  const { action, timeoutMs, duties, mode, realmPolicy, resources } = objective;
  const execution = {
    ...(mode !== undefined && { mode }),
    ...(realmPolicy && { realmPolicy }),
    ...(resources && { resources }),
  };
  if (duties === undefined) {
    return { action, timeoutMs, ...execution };
  }
  if (!Array.isArray(duties) || duties.length > maxDuties) {
    throw new Error("Settlement budget exceeded");
  }
  const pending: Duty[] = duties.map(normalize);
  if (new Set(pending.map((d) => d.id)).size !== pending.length) {
    throw new Error("Duplicate rule in settlement");
  }
  const done = new Set<string>();
  const result: Duty[] = [];
  while (pending.length > 0) {
    const next = choose(pending, done);
    if (!next) {
      throw new Error(`Unreachable settlement proof: ${pending.map((d) => d.id).join(", ")}`);
    }
    if (ids.has(next.id) || done.has(next.id)) {
      throw new Error(`Duplicate rule: ${next.id}`);
    }
    result.push(next);
    done.add(next.id);
    pending.splice(pending.indexOf(next), 1);
  }
  return { action, timeoutMs, ...execution, duties: result };
}

/** Resolve ties by stable identifier, never registration order or host locale. */
function choose(duties: readonly Duty[], done: ReadonlySet<string>): Duty | undefined {
  let selected: Duty | undefined;
  for (const duty of duties) {
    if (
      !done.has(duty.id) &&
      duty.after.every((key) => done.has(key)) &&
      (!selected || duty.id < selected.id)
    ) {
      selected = duty;
    }
  }
  return selected;
}

export { certify, choose, eligible, evidence, named, ordered, reservedAction };
