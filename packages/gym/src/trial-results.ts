import type { BatchManifest, Receipt, Slot, TrialsPlan } from "./gym.types.ts";
import { isPresent } from "./roles.ts";

interface Attempt extends Slot {
  readonly attempt: string;
  readonly supersedes?: string;
  readonly baseline: string;
  readonly disposition: "invalid" | "fenced" | "graded";
}

interface AttemptReceipt extends Receipt {
  readonly attempt: string;
}

type TrialOutcome =
  | { readonly status: "empty" }
  | { readonly status: "interrupted"; readonly missing: readonly string[]; readonly physical: number }
  | {
      readonly status: "complete" | "stopped";
      readonly receipts: readonly AttemptReceipt[];
      readonly physical: number;
    };

function validReceipt(slot: Slot, row: unknown): row is Receipt {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    return false;
  }
  const receipt = row as Partial<Receipt>;
  return (
    receipt.id === slot.id &&
    receipt.subject === slot.subject &&
    isPresent(receipt.evidence) &&
    isPresent(receipt.observationVersion) &&
    (receipt.end === "terminated" || receipt.end === "truncated") &&
    receipt.cleaned === true &&
    Number.isFinite(receipt.reward)
  );
}

/** The admission ledger, not arrival order, chooses the one current physical attempt. */
function headsFor(plan: TrialsPlan, admitted: readonly Attempt[]): Map<string, Attempt> {
  const slots = new Map(plan.batch.slots.map((slot) => [slot.id, slot]));
  const seen = new Set<string>();
  const heads = new Map<string, Attempt>();
  let remaining = plan.replacements;
  for (const entry of admitted) {
    const slot = slots.get(entry.id);
    if (!slot || entry.subject !== slot.subject || !isPresent(entry.attempt) || !isPresent(entry.baseline)) {
      throw new Error("Unbound trial admission");
    }
    const previous = heads.get(entry.id);
    if (seen.has(entry.attempt) || entry.supersedes !== previous?.attempt) {
      throw new Error("Duplicate or forked trial admission");
    }
    if (previous) {
      if (!["invalid", "fenced"].includes(previous.disposition) || previous.baseline !== entry.baseline || remaining === 0) {
        throw new Error("Ineligible replacement");
      }
      remaining -= 1;
    }
    heads.set(entry.id, entry);
    seen.add(entry.attempt);
  }
  return heads;
}

/** stoppedAfter is the committed prefix boundary from an authorized early close, never a receipt count. */
function settleTrials(
  plan: TrialsPlan,
  admitted: readonly Attempt[],
  receipts: readonly AttemptReceipt[],
  stoppedAfter?: number,
): TrialOutcome {
  const { slots } = plan.batch;
  const boundary = stoppedAfter ?? slots.length;
  if (!Number.isSafeInteger(boundary) || boundary < 0 || boundary > slots.length) {
    throw new Error("Invalid stop boundary");
  }
  const heads = headsFor(plan, admitted);
  const byAttempt = new Map(admitted.map((entry) => [entry.attempt, entry]));
  const rows = new Map<string, AttemptReceipt>();
  for (const receipt of receipts) {
    const attempt = byAttempt.get(receipt.attempt);
    if (!attempt || !validReceipt(attempt, receipt) || rows.has(receipt.attempt)) {
      throw new Error("Invalid, duplicate or foreign receipt");
    }
    rows.set(receipt.attempt, receipt);
  }
  if (slots.length === 0) {
    return { status: "empty" };
  }
  const physical = admitted.length;
  const missing: string[] = [];
  const ordered: AttemptReceipt[] = [];
  for (const [index, slot] of slots.entries()) {
    const head = heads.get(slot.id);
    if (index >= boundary) {
      if (head) {
        throw new Error("Cannot skip an admitted trial");
      }
      continue;
    }
    const row = head?.disposition === "graded" ? rows.get(head.attempt) : undefined;
    if (row) {
      ordered.push(row);
    } else {
      missing.push(slot.id);
    }
  }
  if (missing.length > 0) {
    return { status: "interrupted", missing, physical };
  }
  return { status: boundary < slots.length ? "stopped" : "complete", receipts: ordered, physical };
}

function results(batch: BatchManifest, receipts: readonly Receipt[]): Receipt[] {
  const byId = new Map(receipts.map((row) => [row.id, row]));
  if (batch.slots.length === 0 || byId.size !== receipts.length || receipts.length !== batch.slots.length) {
    throw new Error("Expected one receipt per trial");
  }
  return batch.slots.map((slot) => {
    const row = byId.get(slot.id);
    if (!validReceipt(slot, row)) {
      throw new Error(`Invalid receipt for trial: ${slot.id}`);
    }
    return row;
  });
}

export type { Attempt, AttemptReceipt, TrialOutcome };
export { results, settleTrials, validReceipt };
