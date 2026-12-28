import { isCertified } from "@seatd/program/monitor";
import type { BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Cut } from "../run/reactions.types.ts";

// The endpoint's terminal control decision alone is not evidence of a grade.
// In particular cleanup failure can turn a pending success into "failure".
function measured(cut: Cut, plan: BatchRecord["plan"]): string {
  if (cut.phase !== "closed" || cut.cleanup !== "proven") {
    return "uncertain";
  }
  if (cut.invalidated !== undefined || cut.ruleFailure || cut.forbidden !== undefined) {
    return "invalid";
  }
  const { disposition, terminalLabel } = cut;
  if (
    terminalLabel !== undefined &&
    ["incomplete", "not-ready", "invalid", "cancelled"].includes(terminalLabel)
  ) {
    return terminalLabel;
  }
  if (disposition === "success" || disposition === "graduated") {
    return completed(cut, plan, disposition);
  }
  if (
    disposition === undefined ||
    disposition === "" ||
    disposition === "uncertain" ||
    disposition === "expired"
  ) {
    return "uncertain";
  }
  return negative(cut, plan);
}

// A program can complete successfully after a negative observation. Its
// independently admitted sealed monitor, not the caller's stop payload,
// determines whether this application counts toward a completion target.
function completed(cut: Cut, plan: BatchRecord["plan"], disposition: string): string {
  const receipt = cut.proofs?.[0]?.receipt;
  if (!receipt || receipt.application.length === 0) {
    return "missing-proof";
  }
  const predicates =
    plan.objective.specs?.filter((spec) => spec.isSealed && Object.hasOwn(spec.state, "batchSuccess")) ?? [];
  if (predicates.length === 0) {
    if (cut.terminalLabel === "graded") {
      return "missing-grade";
    }
    return disposition;
  }
  let positive = true;
  for (const spec of predicates) {
    const monitor = cut.monitors?.[spec.name];
    if (
      !(monitor && isCertified(spec, monitor.state) && spec.observes.includes(receipt.outcome)) ||
      typeof monitor.values.batchSuccess !== "boolean"
    ) {
      return "missing-grade";
    }
    if (!monitor.values.batchSuccess) {
      positive = false;
    }
  }
  if (!positive) {
    return "loss";
  }
  return disposition;
}

function negative(cut: Cut, plan: BatchRecord["plan"]): string {
  const { disposition, receipt, terminalLabel } = cut;
  const { criterion, contract } = plan.objective;
  if (criterion && disposition === "exhausted" && cut.assessments?.length === criterion.limit) {
    return disposition;
  }
  if (
    disposition === "failure" &&
    receipt !== undefined &&
    receipt.application.length > 0 &&
    cut.finish === undefined
  ) {
    if (!(contract || criterion) && receipt.outcome === "check.failed") {
      return disposition;
    }
    if (contract && terminalLabel === "loss" && receipt.outcome === cut.event) {
      return disposition;
    }
  }
  return "missing-grade";
}

function measureSlot(
  journal: ReturnType<typeof reactions>,
  run: string,
  lifetime: Lifetime | undefined,
): string {
  if (!lifetime?.settled || lifetime.fault !== undefined || lifetime.cancelled) {
    return "uncertain";
  }
  if (!lifetime.live) {
    return "expired";
  }
  const { cut } = journal.read(run);
  if (
    cut.disposition === "expired" &&
    cut.cleanup === "proven" &&
    !cut.request &&
    !journal.queries.hasRequest(run)
  ) {
    return "expired";
  }
  return measured(cut, lifetime.plan);
}

export { measured, measureSlot };
