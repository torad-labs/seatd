import type { EvidencePort } from "@seatd/workflow/reactions";
import { eligible } from "@seatd/workflow/requirements";

import type { ChildResult } from "./child-result.types.ts";

interface Observation {
  readonly result?: ChildResult;
  readonly id: string;
  readonly producer: string;
  readonly generation: number;
  readonly subject: string;
  readonly version: number;
  readonly reference: string;
  readonly isPositive: boolean;
  /** One-based within this run, producer and generation. Omit for historical unordered ports. */
  readonly sequence?: number;
}

interface Captured {
  readonly ordinal: number;
  readonly fact: Observation;
}

interface Frontier {
  readonly ports: readonly EvidencePort[];
  readonly mailbox: readonly Captured[];
  readonly consumed: readonly Captured[];
  /** Latest revision per port while cleanup drains. The workload mailbox remains frozen. */
  readonly revised?: readonly Observation[];
}

/** The typed port, not the transport object's insertion order, defines the payload bytes. */
function observationBytes(fact: Observation): string {
  const { id, producer, generation, subject, version, reference, isPositive } = fact;
  const record = {
    id,
    producer,
    generation,
    subject,
    version,
    reference,
    isPositive,
    ...(fact.result !== undefined && { result: fact.result }),
    ...(fact.sequence !== undefined && { sequence: fact.sequence }),
  };
  if (Object.keys(record).length !== Object.keys(fact).length) {
    throw new Error("Unexpected evidence fields");
  }
  return JSON.stringify(record);
}

function duplicate(frontier: Frontier | undefined, fact: Observation): boolean {
  const prior = frontier?.mailbox.find((record) => record.fact.id === fact.id);
  if (!prior) {
    return false;
  }
  if (observationBytes(prior.fact) !== observationBytes(fact)) {
    throw new Error(`Conflicting evidence for ${fact.id}`);
  }
  return true;
}

// The plan bounds total storage (one delivery per port). Reserve independent credit per
// ordered source so a blocked stream cannot exhaust its predecessor's admission window.
const windowSize = 8;
const maxReference = 4096;

interface Source {
  producer: string;
  generation: number;
  received: number;
  consumed: number;
}

function sameSource(left: Observation, right: Observation): boolean {
  return left.producer === right.producer && left.generation === right.generation;
}

function sources(frontier: Frontier | undefined): Source[] {
  const result = new Map<string, Source>();
  if (!frontier) {
    return [];
  }
  const done = new Set(frontier.consumed.map(({ fact }) => fact.id));
  for (const { fact } of frontier.mailbox) {
    const { producer, generation, sequence } = fact;
    if (sequence !== undefined) {
      const key = `${producer}:${generation}`;
      const source = result.get(key) ?? { producer, generation, received: 0, consumed: 0 };
      source.received = sequence;
      if (done.has(fact.id)) {
        source.consumed = sequence;
      }
      result.set(key, source);
    }
  }
  return [...result.values()];
}

function admitSource(frontier: Frontier, fact: Observation): void {
  const prior = frontier.mailbox.filter((record) => sameSource(record.fact, fact));
  if (prior.some((record) => (record.fact.sequence === undefined) !== (fact.sequence === undefined))) {
    throw new Error("Cannot mix ordered and unordered evidence on one source");
  }
  if (fact.sequence === undefined) {
    return;
  }
  if (fact.sequence !== prior.length + 1) {
    throw new Error("Conflicting source sequence or gap");
  }
  const consumed = frontier.consumed.filter((record) => sameSource(record.fact, fact));
  if (prior.length - consumed.length >= windowSize) {
    throw new Error("Evidence backpressure: retry after source consumption");
  }
  if (fact.reference.length > maxReference) {
    throw new Error("Evidence reference exceeds the source limit");
  }
}

function capture(
  frontier: Frontier,
  fact: Observation,
  options: { subject: string; version: number; ordinal: number },
): Frontier {
  observationBytes(fact);
  const port = frontier.ports.find((candidate) => candidate.id === fact.id);
  if (
    !port ||
    port.producer !== fact.producer ||
    port.generation !== fact.generation ||
    fact.subject !== options.subject ||
    fact.version !== options.version ||
    typeof fact.reference !== "string" ||
    !fact.reference ||
    typeof fact.isPositive !== "boolean" ||
    duplicate(frontier, fact)
  ) {
    throw new Error(`Unmatched evidence: ${fact.id}`);
  }
  admitSource(frontier, fact);
  return { ...frontier, mailbox: [...frontier.mailbox, { ordinal: options.ordinal, fact }] };
}

/** A blocked delivery cannot hide its producer. Ingress order breaks ties between ready deliveries. */
function nextEvidence(frontier: Frontier): Captured | undefined {
  const done = new Set(frontier.consumed.map((record) => record.fact.id));
  const blocked = new Set<string>();
  for (const record of frontier.mailbox) {
    const { fact } = record;
    const source = `${fact.producer}:${fact.generation}`;
    if (!(done.has(fact.id) || blocked.has(source))) {
      const port = frontier.ports.find((candidate) => candidate.id === fact.id);
      if (port && eligible(port, done)) {
        return record;
      }
      if (fact.sequence !== undefined) {
        blocked.add(source);
      }
    }
  }
  return undefined;
}

/** A new source position is not permission to overwrite the observation the run used. */
function changeOf(
  prior: Observation,
  fact: Observation,
  received: number | undefined,
): "superseded" | "withdrawn" | "corrected" {
  observationBytes(fact);
  if (
    fact.id !== prior.id ||
    fact.subject !== prior.subject ||
    fact.producer !== prior.producer ||
    fact.generation !== prior.generation ||
    fact.result !== undefined ||
    prior.result !== undefined ||
    typeof fact.isPositive !== "boolean" ||
    typeof fact.reference !== "string" ||
    !fact.reference ||
    fact.reference.length > maxReference ||
    !Number.isSafeInteger(fact.version) ||
    fact.version < prior.version
  ) {
    throw new Error("Unmatched evidence revision");
  }
  if (received === undefined) {
    if (fact.sequence !== undefined || fact.version === prior.version) {
      throw new Error("Conflicting unordered evidence");
    }
  } else if (fact.sequence !== received + 1 || !Number.isSafeInteger(fact.sequence)) {
    throw new Error("Conflicting source sequence or gap");
  }
  if (fact.version > prior.version) {
    return "superseded";
  }
  if (fact.reference === prior.reference && fact.isPositive === prior.isPositive) {
    throw new Error("Unchanged evidence at a new position");
  }
  if (fact.isPositive) {
    return "corrected";
  }
  return "withdrawn";
}

function receivedThrough(frontier: Frontier, fact: Observation): number | undefined {
  return (
    frontier.revised?.findLast((change) => sameSource(change, fact))?.sequence ??
    frontier.mailbox.findLast((row) => sameSource(row.fact, fact))?.fact.sequence
  );
}

function revisedFrontier(frontier: Frontier | undefined, fact: Observation, reason: string): Frontier {
  const prior =
    frontier?.revised?.find((row) => row.id === fact.id) ??
    frontier?.mailbox.find((row) => row.fact.id === fact.id)?.fact;
  if (!(frontier && prior) || changeOf(prior, fact, receivedThrough(frontier, fact)) !== reason) {
    throw new Error("Invalid evidence revision");
  }
  const others = frontier.revised?.filter((row) => row.id !== fact.id) ?? [];
  return { ...frontier, revised: [...others, fact] };
}

export type { Frontier, Observation };
export {
  capture,
  changeOf,
  duplicate,
  nextEvidence,
  observationBytes,
  receivedThrough,
  revisedFrontier,
  sources,
};
