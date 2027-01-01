import type { Fields } from "@seatd/program/reactions";
import {
  type BatchRecord,
  summary as batchSummaryOf,
  grade,
} from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { childResult, exportedFields } from "../run/child-result.policy.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import { isStateFieldValue } from "../run/values.policy.ts";

const MAX_WINNING_SLOTS = 256;
const SLOT_VALUE_MAX_DEPTH = 5;
const STATE_FIELD_MAX_DEPTH = 16;

interface BatchEvaluationOptions {
  readonly rows?: Endpoints;
  readonly journal?: ReactionStore;
}

function isBatchCancelled(record: BatchRecord): boolean {
  return record.slots.some(
    (slot) =>
      (slot.state === "cancelled" || slot.state === "withdrawing") && slot.disposition !== "early-stop",
  );
}

function isHaltedWithQuarantine(record: BatchRecord): boolean {
  const hasActive = record.slots.some((slot) => slot.state === "active" || slot.state === "withdrawing");
  return !hasActive && record.slots.some((slot) => slot.state === "quarantined");
}

function readSlotOutcome(run: string, options?: BatchEvaluationOptions): ChildResult | undefined {
  if (options?.rows === undefined || options.journal === undefined) {
    return undefined;
  }
  if (options.rows.read(run)?.live === undefined) {
    return undefined;
  }
  return childResult(options.journal.read(run).cut);
}

function collectBatchSlotOutcomes(
  record: BatchRecord,
  options?: BatchEvaluationOptions,
): {
  readonly primaryOutcome: ChildResult | undefined;
  readonly slotResults: readonly Fields[string][];
  readonly rawSlotResults: readonly unknown[];
} {
  let primaryOutcome: ChildResult | undefined;
  const slotResults: Fields[string][] = [];
  const rawSlotResults: unknown[] = [];
  const depthOffset = STATE_FIELD_MAX_DEPTH - SLOT_VALUE_MAX_DEPTH;
  for (const slot of record.slots.slice(0, MAX_WINNING_SLOTS)) {
    const slotGrade = grade(slot);
    const outcome = readSlotOutcome(slot.run, options);
    if (
      primaryOutcome === undefined &&
      outcome !== undefined &&
      (slotGrade === "success" || record.slots.length === 1)
    ) {
      primaryOutcome = outcome;
    }
    const baseEntry = {
      id: slot.id,
      run: slot.run,
      subject: slot.subject,
      grade: slotGrade,
      ...(slot.disposition !== undefined && { disposition: slot.disposition }),
    };
    rawSlotResults.push({ ...baseEntry, ...(outcome?.value !== undefined && { value: outcome.value }) });
    const canEmbed = outcome?.value !== undefined && isStateFieldValue(outcome.value, depthOffset);
    slotResults.push({ ...baseEntry, ...(canEmbed && { value: outcome.value }) });
  }
  return { primaryOutcome, slotResults, rawSlotResults };
}

function buildSettledBatchOutcome(
  link: Link,
  record: BatchRecord,
  options: {
    readonly view: ReturnType<typeof batchSummaryOf>;
    readonly evaluation?: BatchEvaluationOptions;
  },
): ChildResult {
  const { view, evaluation } = options;
  const winningSlots = record.slots
    .filter((slot) => grade(slot) === "success")
    .map((slot) => slot.id)
    .slice(0, MAX_WINNING_SLOTS);
  const { primaryOutcome, slotResults, rawSlotResults } = collectBatchSlotOutcomes(record, evaluation);
  const fields: Fields = {
    ...(primaryOutcome !== undefined && exportedFields(primaryOutcome)),
    batchStatus: view.status,
    expected: view.counts.expected,
    success: view.counts.success,
    loss: view.counts.loss,
    graded: view.counts.graded,
    skipped: view.counts.skipped,
    invalid: view.counts.invalid,
    replacements: view.counts.replacements,
    winningSlots,
    slotResults,
    resultsJson: JSON.stringify(rawSlotResults),
    valuesJson: JSON.stringify(primaryOutcome?.values ?? view.counts),
  };
  if (view.status === "complete" || view.status === "stopped" || view.status === "empty") {
    return {
      status: "success",
      reference: `batch:${link.digest}`,
      value: fields,
      ...(primaryOutcome?.values !== undefined && { values: primaryOutcome.values }),
    };
  }
  if (view.status === "insufficient" || view.status === "invalid") {
    return {
      status: "failure",
      value: fields,
      ...(primaryOutcome?.values !== undefined && { values: primaryOutcome.values }),
    };
  }
  return { status: "incomplete" };
}

function evaluateSettledBatch(
  link: Link,
  batches: Batches,
  options?: BatchEvaluationOptions,
): ChildResult | "pending" | "expired" {
  const record = batches.read(link.child);
  if (record === undefined) {
    return "pending";
  }
  const view = batchSummaryOf(record);
  const wasCancelled = isBatchCancelled(record);
  if (view.counts.unresolved > 0) {
    if (wasCancelled) {
      return { status: "cancelled" };
    }
    if (isHaltedWithQuarantine(record)) {
      return { status: "incomplete" };
    }
    if (Date.now() >= link.deadline) {
      return "expired";
    }
    return "pending";
  }
  if (wasCancelled) {
    return { status: "cancelled" };
  }
  if (Date.now() >= link.deadline) {
    return { status: "incomplete" };
  }
  return buildSettledBatchOutcome(link, record, {
    view,
    ...(options !== undefined && { evaluation: options }),
  });
}

export type { BatchEvaluationOptions };
export { evaluateSettledBatch };
