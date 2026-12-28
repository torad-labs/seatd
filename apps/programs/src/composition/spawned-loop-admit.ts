import type { Batch, Extension, ProgramPlan } from "@seatd/program/reactions";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { checkTime, type Escrow, remaining, reserveWithin } from "../adapters/sqlite/link-escrow.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type {
  SpawnedLoopKind,
  SpawnedLoopRecord,
  SpawnedLoopStore,
} from "../adapters/sqlite/spawned-loops.sqlite.ts";
import {
  ancestorCeilingOf,
  hasForeignRunReference,
  readSubprogramEscrowUsage,
} from "../adapters/sqlite/subprogram-schema.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { admit as admitRun } from "./run-admission.ts";
import type { CompiledSubprogramProposal } from "./spawned-loop-proposal.ts";

interface SubprogramAdmissionContext {
  readonly store: WorkflowStore;
  readonly rows: Endpoints;
  readonly batches: Batches;
  readonly links: Links;
  readonly loops: SpawnedLoopStore;
  readonly journal: ReturnType<typeof reactions>;
}

interface SubprogramAdmissionRequest {
  readonly parentRun: string;
  readonly parentPlan: ProgramPlan;
  readonly operation: string;
  readonly kind: SpawnedLoopKind;
  readonly childRunId: string;
  readonly subject: string;
  readonly wakeScope: string;
  readonly wakeKey: string;
  readonly wakeEvent: string;
  readonly compiled: CompiledSubprogramProposal;
}

function isRunIdTakenAnywhere(ctx: SubprogramAdmissionContext, id: string): boolean {
  return (
    ctx.loops.read(id) !== undefined ||
    ctx.rows.read(id) !== undefined ||
    ctx.batches.read(id) !== undefined ||
    ctx.store.isRemoved(id) ||
    ctx.store.list().some((entry) => entry.id === id) ||
    ctx.journal.list().includes(id) ||
    hasForeignRunReference(ctx.store.db, id)
  );
}

function serializedBatchOf(batch: Batch | undefined): string | null {
  if (batch === undefined) {
    return null;
  }
  return JSON.stringify(batch);
}

function isSameOwnedExecution(existing: SpawnedLoopRecord, req: SubprogramAdmissionRequest): boolean {
  return (
    existing.parent === req.parentRun &&
    existing.operation === req.operation &&
    existing.kind === req.kind &&
    existing.subject === req.subject &&
    existing.isBatch === (req.compiled.batch !== undefined) &&
    existing.batchJson === serializedBatchOf(req.compiled.batch) &&
    JSON.stringify(existing.plan) === JSON.stringify(req.compiled.plan)
  );
}

function availableEscrowFor(ctx: SubprogramAdmissionContext, limits: Extension, parentRun: string): Escrow {
  const subUsage = readSubprogramEscrowUsage(ctx.store.db, parentRun);
  return remaining(
    limits,
    [...ctx.links.list(parentRun).map((link) => link.escrow), ...subUsage.escrows],
    ctx.links.attemptCount(parentRun) + subUsage.attempts,
  );
}

function subprogramDeadlineOf(ctx: SubprogramAdmissionContext, req: SubprogramAdmissionRequest): number {
  const ceiling = ancestorCeilingOf(ctx.store.db, ctx.journal, { run: req.parentRun });
  const { cut } = ctx.journal.read(req.parentRun);
  let horizon = cut.deadline;
  if (horizon === Number.MAX_SAFE_INTEGER) {
    horizon = Date.now() + req.parentPlan.objective.timeoutMs;
  }
  const { plan, port } = req.compiled;
  let cleanup = plan.endpoint?.cleanupMs ?? 0;
  for (const cap of plan.caps ?? []) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream") {
      cleanup += cap.endpoint.cleanupMs;
    }
  }
  const deadline = Math.min(ceiling, horizon) - port.reserveMs - cleanup;
  checkTime(plan, deadline);
  return deadline;
}

function ensureProposalBudget(
  ctx: SubprogramAdmissionContext,
  parentPlan: ProgramPlan,
  options: { readonly parentRun: string },
): Extension {
  const { extension } = parentPlan.objective;
  if (extension === undefined) {
    throw new Error("Parent has no extension budget");
  }
  if (availableEscrowFor(ctx, extension, options.parentRun).proposals < 1) {
    throw new Error("Attachment proposal budget exhausted");
  }
  return extension;
}

function debitRefusedSubprogramAttempt(
  ctx: SubprogramAdmissionContext,
  parentPlan: ProgramPlan,
  options: { readonly parentRun: string; readonly operation: string },
): void {
  const { extension } = parentPlan.objective;
  if (extension === undefined) {
    return;
  }
  ctx.store.db
    .transaction(() => {
      if (availableEscrowFor(ctx, extension, options.parentRun).proposals >= 1) {
        ctx.loops.recordAttempt(options.parentRun, options.operation, false);
      }
    })
    .immediate();
}

function buildAdmittedLoopRecord(
  req: SubprogramAdmissionRequest,
  options: { readonly escrow: Escrow; readonly deadline: number },
): SpawnedLoopRecord {
  const { batch, plan } = req.compiled;
  return {
    child: req.childRunId,
    parent: req.parentRun,
    operation: req.operation,
    kind: req.kind,
    subject: req.subject,
    isBatch: batch !== undefined,
    batchJson: serializedBatchOf(batch),
    escrow: options.escrow,
    wakeScope: req.wakeScope,
    wakeKey: req.wakeKey,
    wakeEvent: req.wakeEvent,
    isWakePending: req.kind === "loop" && req.wakeScope.length > 0 && req.wakeEvent.length > 0,
    deadline: options.deadline,
    state: "running",
    plan,
  };
}

function admitSubprogramExecution(
  ctx: SubprogramAdmissionContext,
  req: SubprogramAdmissionRequest,
): { readonly record: SpawnedLoopRecord; readonly isReused: boolean } {
  return ctx.store.db
    .transaction(() => {
      const existing = ctx.loops.read(req.childRunId);
      if (existing !== undefined) {
        if (!isSameOwnedExecution(existing, req)) {
          throw new Error(`Subprogram run ID ${req.childRunId} is already in use`);
        }
        return { record: existing, isReused: true };
      }
      const limits = ensureProposalBudget(ctx, req.parentPlan, { parentRun: req.parentRun });
      if (isRunIdTakenAnywhere(ctx, req.childRunId)) {
        throw new Error(`Subprogram run ID ${req.childRunId} is already in use`);
      }
      const available = availableEscrowFor(ctx, limits, req.parentRun);
      const { batch, plan } = req.compiled;
      const escrow = reserveWithin(plan, available, {
        maxDepth: limits.maxDepth,
        ...(batch !== undefined && { batch }),
      });
      const deadline = subprogramDeadlineOf(ctx, req);
      if (batch === undefined) {
        admitRun(
          { rows: ctx.rows, store: ctx.store, journal: ctx.journal },
          { id: req.childRunId, action: "run", plan, subject: req.subject },
          undefined,
        );
      } else {
        ctx.batches.admit(req.childRunId, plan, batch);
      }
      const record = buildAdmittedLoopRecord(req, { escrow, deadline });
      ctx.loops.recordAttempt(req.parentRun, req.operation, true);
      ctx.loops.register(record);
      return { record, isReused: false };
    })
    .immediate();
}

export {
  admitSubprogramExecution,
  debitRefusedSubprogramAttempt,
  ensureProposalBudget,
  isRunIdTakenAnywhere,
};
