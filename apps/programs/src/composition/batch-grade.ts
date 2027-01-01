import { isCertified } from "@seatd/program/monitor";
import type { Batches, BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Cut } from "../run/reactions.types.ts";
import {
  hasDescendantCleanupFailure,
  isDeferredSlotRetirement,
  isFailedRow,
} from "./descendant-retirement.ts";

const DEFERRED_RETIRE_PARK_MS = 250;

// A failed cleanup counts only if the run kept its result. Older journals replaced it with failure.
function measured(cut: Cut, plan: BatchRecord["plan"], isResultKept = false): string {
  if (cut.phase !== "closed" || !(cut.cleanup === "proven" || (isResultKept && cut.cleanup === "failed"))) {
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

function measureSlot(journal: ReactionStore, run: string, lifetime: Lifetime | undefined): string {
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
  return measured(cut, lifetime.plan, lifetime.cleanupFault !== undefined);
}

function resolveSlotDisposition(
  journal: ReactionStore,
  run: string,
  options: {
    readonly lifetime: Lifetime | undefined;
    readonly state: string;
    readonly prior: string | undefined;
  },
): string {
  const { lifetime, state, prior } = options;
  let disposition = "cancelled";
  if (lifetime?.live) {
    disposition = journal.read(run).cut.disposition ?? "uncertain";
  } else if (state === "active") {
    disposition = "expired";
  }
  if (prior === "uncertain") {
    return "uncertain";
  }
  if (state === "withdrawing" && prior === "early-stop" && disposition !== "uncertain") {
    return "early-stop";
  }
  return disposition;
}

interface SlotFinishContext {
  readonly journal: ReactionStore;
  readonly leases: Endpoints;
  readonly links: Links;
  readonly queue: Batches;
}

type SlotFinishDecision =
  | { readonly kind: "skip" }
  | { readonly kind: "park"; readonly deadline: number }
  | {
      readonly kind: "finish";
      readonly disposition: string;
      readonly isQuarantined: boolean;
      readonly isUnissued?: boolean;
    };

function isRetiredCleanRow(row: Lifetime | undefined): boolean {
  return row?.settled === true && row.isRetired === true && row.cleanupFault === undefined;
}

function decideBatchSlotFinish(
  ctx: SlotFinishContext,
  group: BatchRecord,
  slot: BatchRecord["slots"][number],
  staleState: string,
): SlotFinishDecision {
  const { run, state, disposition: prior } = slot;
  if (state === "settled" || state === "cancelled" || (staleState === "active" && state === "withdrawing")) {
    return { kind: "skip" };
  }
  const lifetime = ctx.leases.read(run);
  if (lifetime && !lifetime.settled) {
    return { kind: "park", deadline: lifetime.started + lifetime.plan.objective.timeoutMs };
  }
  if (isDeferredSlotRetirement(ctx.links, ctx.leases, { run, lifetime, batches: ctx.queue })) {
    return { kind: "park", deadline: Date.now() + DEFERRED_RETIRE_PARK_MS };
  }
  const isRetiredCancelledSlot =
    state === "withdrawing" && prior !== "uncertain" && isRetiredCleanRow(lifetime);
  if (
    (!isRetiredCancelledSlot && isFailedRow(lifetime)) ||
    hasDescendantCleanupFailure(ctx.links, ctx.leases, ctx.queue, run)
  ) {
    return { kind: "finish", disposition: "uncertain", isQuarantined: true };
  }
  if (group.batch.completion && state === "active" && prior !== "uncertain") {
    const disposition = measureSlot(ctx.journal, run, lifetime);
    return {
      kind: "finish",
      disposition,
      isUnissued: disposition === "expired",
      isQuarantined: disposition === "uncertain",
    };
  }
  const disposition = resolveSlotDisposition(ctx.journal, run, { lifetime, state, prior });
  return { kind: "finish", disposition, isQuarantined: disposition === "uncertain" };
}

export { decideBatchSlotFinish, isRetiredCleanRow, measured, measureSlot, resolveSlotDisposition };
