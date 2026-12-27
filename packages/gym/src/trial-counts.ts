import type { TrialsPlan } from "./gym.types.ts";
import { type Attempt, type AttemptReceipt, settleTrials, validReceipt } from "./trial-results.ts";

type RawReceipt = Pick<AttemptReceipt, "id" | "subject" | "attempt"> & Partial<AttemptReceipt>;
type Exclusion = "invalid" | "fenced" | "missing-grade" | "invalid-receipt" | "skipped" | "unallocated";

interface TrialCounts extends Readonly<Record<"flat", boolean>> {
  readonly expected: number;
  readonly physical: number;
  readonly replacements: number;
  readonly graded: number;
  readonly correct: number;
  readonly wrong: number;
  readonly invalid: number;
  readonly unresolved: number;
  readonly skipped: number;
  readonly exclusions: Readonly<Record<string, Exclusion>>;
}

function indexRows(admitted: readonly Attempt[], receipts: readonly RawReceipt[]): Map<string, RawReceipt> {
  const ledger = new Map(admitted.map((entry) => [entry.attempt, entry]));
  const rows = new Map<string, RawReceipt>();
  for (const row of receipts) {
    const entry = ledger.get(row.attempt);
    if (
      entry === undefined ||
      entry.id !== row.id ||
      entry.subject !== row.subject ||
      rows.has(row.attempt)
    ) {
      throw new Error("Duplicate or foreign trial receipt");
    }
    rows.set(row.attempt, row);
  }
  return rows;
}

function grade(head: Attempt, row: RawReceipt | undefined): number | Exclusion {
  if (head.disposition !== "graded") {
    return head.disposition;
  }
  if (row?.reward === undefined) {
    return "missing-grade";
  }
  if (!validReceipt(head, row)) {
    return "invalid-receipt";
  }
  return row.reward;
}

/** Count current heads before selection. Only verified binary grades imply correct or wrong. */
function trialCounts(
  plan: TrialsPlan,
  admitted: readonly Attempt[],
  receipts: readonly RawReceipt[],
  stoppedAfter?: number,
): TrialCounts {
  // Validate the allocation chains and authorized stop independently of incomplete native evidence.
  settleTrials(plan, admitted, [], stoppedAfter);
  const rows = indexRows(admitted, receipts);
  const heads = new Map(admitted.map((entry) => [entry.id, entry]));
  const { slots } = plan.batch;
  const boundary = stoppedAfter ?? slots.length;
  const exclusions = new Map<string, Exclusion>();
  const rewards: number[] = [];
  let invalid = 0;
  for (const [index, slot] of slots.entries()) {
    const head = heads.get(slot.id);
    let result: number | Exclusion = "unallocated";
    if (head !== undefined) {
      result = grade(head, rows.get(head.attempt));
    } else if (index >= boundary) {
      result = "skipped";
    }
    if (typeof result === "number") {
      rewards.push(result);
    } else {
      exclusions.set(slot.id, result);
      if (result === "invalid" || result === "invalid-receipt") {
        invalid += 1;
      }
    }
  }
  return {
    expected: slots.length,
    physical: admitted.length,
    replacements: admitted.length - heads.size,
    graded: rewards.length,
    correct: rewards.filter((reward) => reward === 1).length,
    wrong: rewards.filter((reward) => reward === 0).length,
    flat: new Set(rewards).size === 1,
    invalid,
    unresolved: boundary - rewards.length - invalid,
    skipped: slots.length - boundary,
    exclusions: Object.fromEntries(exclusions),
  };
}

export type { TrialCounts };
export { trialCounts };
