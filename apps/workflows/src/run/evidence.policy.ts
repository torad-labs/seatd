import type { EvidencePort } from "@seatd/workflow/reactions";
import { eligible } from "@seatd/workflow/requirements";

interface Observation {
  readonly id: string;
  readonly producer: string;
  readonly generation: number;
  readonly subject: string;
  readonly version: number;
  readonly reference: string;
  readonly isPositive: boolean;
}

interface Captured {
  readonly ordinal: number;
  readonly fact: Observation;
}

interface Frontier {
  readonly ports: readonly EvidencePort[];
  readonly mailbox: readonly Captured[];
  readonly consumed: readonly Captured[];
}

/** The typed port, not the transport object's insertion order, defines the payload bytes. */
function observationBytes(fact: Observation): string {
  const { id, producer, generation, subject, version, reference, isPositive } = fact;
  const record = { id, producer, generation, subject, version, reference, isPositive };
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
  return { ...frontier, mailbox: [...frontier.mailbox, { ordinal: options.ordinal, fact }] };
}

/** A blocked delivery cannot hide its producer. Ingress order breaks ties between ready deliveries. */
function nextEvidence(frontier: Frontier): Captured | undefined {
  const done = new Set(frontier.consumed.map((record) => record.fact.id));
  return frontier.mailbox.find(({ fact }) => {
    const port = frontier.ports.find((candidate) => candidate.id === fact.id);
    return port !== undefined && !done.has(fact.id) && eligible(port, done);
  });
}

export type { Frontier, Observation };
export { capture, duplicate, nextEvidence };
