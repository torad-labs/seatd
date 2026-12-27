import {
  type Attempt,
  type AttemptReceipt,
  settleTrials,
  type Slot,
  type TrialOutcome,
  type TrialsPlan,
} from "../../packages/gym/src/gym.ts";

interface Allocation extends Slot {
  readonly attempt: string;
  readonly baseline: string;
  readonly supersedes?: string;
  readonly served: string;
  disposition: Attempt["disposition"] | "unresolved";
  receipt?: AttemptReceipt;
}

interface Snapshot {
  readonly plan: TrialsPlan;
  readonly minimum: number;
  readonly served: string;
  readonly allocations: Allocation[];
  readonly authorizedStop?: { readonly after: number; readonly reason: string };
  readonly stop?: { readonly after: number; readonly reason: string };
}

type Outcome = TrialOutcome |
  { readonly status: "insufficient"; readonly eligible: number; readonly minimum: number; readonly physical: number };

function head(snapshot: Snapshot, id: string): Allocation | undefined {
  return snapshot.allocations.findLast(entry => entry.id === id);
}

/** Invoked inside the binding's durable transaction, before a browser receives work. */
function allocate(snapshot: Snapshot, id: string, baseline: string): Allocation {
  const { plan, allocations, served } = snapshot;
  const slot = plan.batch.slots.find(candidate => candidate.id === id);
  if (!slot || !baseline || snapshot.stop) throw new Error("Closed or unknown trial");
  const previous = head(snapshot, id);
  if (previous) {
    if (previous.disposition !== "invalid" && previous.disposition !== "fenced") {
      throw new Error("Current attempt is not replaceable");
    }
    if (previous.baseline !== baseline || allocations.filter(row => row.supersedes).length >= plan.replacements) {
      throw new Error("Replacement requires the original baseline and remaining allowance");
    }
  }
  if (allocations.filter(row => row.disposition === "unresolved").length >= plan.batch.capacity) {
    throw new Error("Trial capacity exhausted");
  }
  const admission: Allocation = {
    ...slot, attempt: crypto.randomUUID(), baseline, served, disposition: "unresolved",
    ...(previous && { supersedes: previous.attempt }),
  };
  allocations.push(admission);
  return admission;
}

interface Evidence {
  attempt: string;
  served: string;
  baseline: string;
  restored: string;
  trace: string;
  outcome: "clean" | "lost" | "damaged" | "invalid";
}

function record(snapshot: Snapshot, id: string, evidence: Evidence): void {
  const current = head(snapshot, id);
  if (!current || current.attempt !== evidence.attempt || current.disposition !== "unresolved" ||
      current.served !== evidence.served || current.baseline !== evidence.baseline) {
    throw new Error("Stale, foreign or duplicate trial result");
  }
  if (!evidence.trace || evidence.restored !== current.baseline) {
    throw new Error("Unresolved mutation: missing trajectory or verified restoration");
  }
  if (evidence.outcome === "invalid") {
    current.disposition = "invalid";
    return;
  }
  current.receipt = {
    id, subject: current.subject, attempt: current.attempt, cleaned: true, evidence: evidence.trace,
    reward: Number(evidence.outcome === "clean"), observationVersion: current.served, end: "terminated",
  };
  current.disposition = "graded";
}

function settle(snapshot: Snapshot): Outcome {
  const { plan, allocations, minimum, stop } = snapshot;
  const attempts: Attempt[] = [];
  const receipts: AttemptReceipt[] = [];
  for (const { disposition, receipt, ...entry } of allocations) {
    if (disposition === "unresolved") {
      const missing = plan.batch.slots.filter(slot => !head(snapshot, slot.id)?.receipt).map(slot => slot.id);
      return { status: "interrupted", missing, physical: allocations.length };
    }
    attempts.push({ ...entry, disposition });
    if (receipt) receipts.push(receipt);
  }
  const result = settleTrials(plan, attempts, receipts, stop?.after);
  if (result.status === "complete" || result.status === "stopped") {
    const eligible = result.receipts.filter(row => row.reward > 0).length;
    if (eligible < minimum) return { status: "insufficient", eligible, minimum, physical: allocations.length };
  }
  return result;
}

/** Only the trusted binding can close an unallocated suffix; a crash never sets this boundary. */
function stopAfter(snapshot: Snapshot, after: number, reason: string): Snapshot {
  if (snapshot.authorizedStop?.after !== after || snapshot.authorizedStop.reason !== reason) {
    throw new Error("Missing authority for this stop boundary");
  }
  if (snapshot.stop || !reason.trim() || after < 1 || after >= snapshot.plan.batch.slots.length ||
      snapshot.allocations.some(row => row.disposition === "unresolved")) {
    throw new Error("Expected a settled prefix and an authorized stop reason");
  }
  const stopped = { ...snapshot, stop: { after, reason } };
  if (settle(stopped).status !== "stopped") throw new Error("Missing required trial or minimum");
  return stopped;
}

export type { Allocation, Evidence, Snapshot };
export { allocate, record, settle, stopAfter };
