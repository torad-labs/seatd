import type { BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";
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
    if (cut.proofs?.[0]?.receipt.application !== undefined) {
      return disposition;
    }
    return "missing-proof";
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

export { measured };
