import type { ProgramPlan } from "@seatd/program/reactions";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { SpawnedLoopKind, SpawnedLoopRecord } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { PrecompiledProposalInput } from "../run/proposal-envelope.policy.ts";
import type { Receipt, Request } from "../run/reactions.types.ts";
import { IDENTIFIER } from "./program-router.ts";
import {
  admitSubprogramExecution,
  debitRefusedSubprogramAttempt,
  ensureProposalBudget,
  isRunIdTakenAnywhere,
} from "./spawned-loop-admit.ts";
import {
  buildSubprogramReceipt,
  compileSubprogramProposal,
  decodeRequestArguments,
  maybePrecompileLoopProposal,
  readStringField,
  resolveChildRunId,
} from "./spawned-loop-proposal.ts";
import {
  closeLoopSubtree,
  isLoopControlledBy,
  type LoopTreeContext,
  summaryForLoop,
} from "./spawned-loop-tree.ts";

interface LoopActionExecutor extends LoopTreeContext {
  waitForRunSettled(runId: string, signal: AbortSignal): Promise<void>;
  settleLoopOnce(record: SpawnedLoopRecord, signal: AbortSignal): Promise<void>;
  finishNaturalLoop(record: SpawnedLoopRecord): Promise<void>;
  onRunChanged(runId: string): void;
  reportError(error: unknown): void;
}

function commitReceipt(
  ctx: Pick<LoopActionExecutor, "loops">,
  parentRun: string,
  options: { readonly request: Request; readonly receipt: Receipt },
): Receipt {
  ctx.loops.saveReceipt(parentRun, options.request.operation, { receipt: options.receipt });
  return options.receipt;
}

function submitChild(
  { managed }: Pick<LoopActionExecutor, "managed">,
  { child, plan, subject }: SpawnedLoopRecord,
): ReturnType<LoopActionExecutor["managed"]["submit"]> {
  return managed.submit({ id: child, action: "run", plan, subject });
}

async function driveAdmittedChild(
  ctx: LoopActionExecutor,
  record: SpawnedLoopRecord,
  signal: AbortSignal,
): Promise<void> {
  if (!record.isBatch) {
    try {
      await submitChild(ctx, record);
    } catch (error) {
      // A child's own fault is its result, which the parent reads as subprogramFailed.
      if (ctx.rows.read(record.child)?.fault === undefined) {
        throw error;
      }
    }
    await ctx.waitForRunSettled(record.child, signal);
    return;
  }
  await ctx.groups.submit({ id: record.child, action: "reconcile" });
}

async function finishSyncRun(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly record: SpawnedLoopRecord; readonly request: Request; readonly signal: AbortSignal },
): Promise<Receipt> {
  const { record, request, signal } = options;
  const childRunId = record.child;
  await driveAdmittedChild(ctx, record, signal);
  await ctx.settleLoopOnce(record, signal);
  const existingReceipt = ctx.loops.readReceipt(parentRun, request.operation);
  if (existingReceipt !== undefined) {
    return existingReceipt;
  }
  if (!record.isBatch) {
    const row = ctx.rows.read(childRunId);
    if (row?.fault !== undefined) {
      const receipt = buildSubprogramReceipt(request, "subprogramFailed", {
        childRunId,
        fields: { childRunId, reason: row.fault },
      });
      return commitReceipt(ctx, parentRun, { request, receipt });
    }
  }
  const receipt = buildSubprogramReceipt(request, "subprogramCompleted", {
    childRunId,
    fields: summaryForLoop(ctx, record),
  });
  return commitReceipt(ctx, parentRun, { request, receipt });
}

function compileAndAdmitSubprogram(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: {
    readonly parentPlan: ProgramPlan;
    readonly request: Request;
    readonly kind: SpawnedLoopKind;
    readonly childRunId: string;
    readonly args: ReturnType<typeof decodeRequestArguments>;
    readonly wakeScope: string;
    readonly wakeKey: string;
    readonly wakeEvent: string;
    readonly precompiled?: PrecompiledProposalInput;
  },
): SpawnedLoopRecord {
  if (!IDENTIFIER.test(options.childRunId)) {
    throw new Error(`Invalid subprogram run ID ${options.childRunId}`);
  }
  const existing = ctx.loops.read(options.childRunId);
  const isOwnedRetry =
    existing !== undefined &&
    existing.parent === parentRun &&
    existing.operation === options.request.operation &&
    existing.kind === options.kind;
  if (!isOwnedRetry) {
    ensureProposalBudget(ctx, options.parentPlan, { parentRun });
  }
  const compiled = compileSubprogramProposal(options.parentPlan, {
    request: options.request,
    rawProposal: readStringField(options.args, "proposal"),
    rawBatch: readStringField(options.args, "batch"),
    ...(options.precompiled !== undefined && { precompiled: options.precompiled }),
  });
  return admitSubprogramExecution(ctx, {
    parentRun,
    parentPlan: options.parentPlan,
    operation: options.request.operation,
    kind: options.kind,
    childRunId: options.childRunId,
    subject: readStringField(options.args, "subject"),
    wakeScope: options.wakeScope,
    wakeKey: options.wakeKey,
    wakeEvent: options.wakeEvent,
    compiled,
  });
}

async function executeSyncRunAction(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly parentPlan: ProgramPlan; readonly request: Request; readonly signal: AbortSignal },
): Promise<Receipt> {
  const args = decodeRequestArguments(options.request);
  const childRunId = resolveChildRunId(readStringField(args, "subRunId"), "sub", {
    parentRun,
    operation: options.request.operation,
  });
  const precompiled = await maybePrecompileLoopProposal(ctx, options.parentPlan, {
    childRunId,
    request: options.request,
    rawProposal: readStringField(args, "proposal"),
    signal: options.signal,
  });
  let record: SpawnedLoopRecord;
  try {
    record = compileAndAdmitSubprogram(ctx, parentRun, {
      parentPlan: options.parentPlan,
      request: options.request,
      kind: "run",
      childRunId,
      args,
      wakeScope: "",
      wakeKey: "",
      wakeEvent: "",
      ...(precompiled !== undefined && { precompiled }),
    });
  } catch (error) {
    debitRefusedSubprogramAttempt(ctx, options.parentPlan, {
      parentRun,
      operation: options.request.operation,
    });
    const fields = { childRunId, reason: messageOf(error) };
    const receipt = buildSubprogramReceipt(options.request, "subprogramFailed", { childRunId, fields });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
  return await finishSyncRun(ctx, parentRun, { record, request: options.request, signal: options.signal });
}

function startBackgroundLoop(ctx: LoopActionExecutor, record: SpawnedLoopRecord): void {
  if (record.isBatch) {
    const pending = ctx.groups.submit({ id: record.child, action: "reconcile" });
    if (pending !== undefined) {
      void pending.then(
        () => ctx.finishNaturalLoop(record),
        (error: unknown) => ctx.reportError(error),
      );
    }
    return;
  }
  const pending = submitChild(ctx, record);
  if (pending !== undefined) {
    void pending.then(
      () => ctx.onRunChanged(record.child),
      (error: unknown) => ctx.reportError(error),
    );
  }
}

async function executeSpawnLoopAction(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly parentPlan: ProgramPlan; readonly request: Request; readonly signal: AbortSignal },
): Promise<Receipt> {
  const args = decodeRequestArguments(options.request);
  const childRunId = resolveChildRunId(readStringField(args, "childRunId"), "loop", {
    parentRun,
    operation: options.request.operation,
  });
  const wakeKey = readStringField(args, "wakeKey") || childRunId;
  const precompiled = await maybePrecompileLoopProposal(ctx, options.parentPlan, {
    childRunId,
    request: options.request,
    rawProposal: readStringField(args, "proposal"),
    signal: options.signal,
  });
  let record: SpawnedLoopRecord;
  try {
    record = compileAndAdmitSubprogram(ctx, parentRun, {
      parentPlan: options.parentPlan,
      request: options.request,
      kind: "loop",
      childRunId,
      args,
      wakeScope: readStringField(args, "wakeScope"),
      wakeKey,
      wakeEvent: readStringField(args, "wakeEvent"),
      ...(precompiled !== undefined && { precompiled }),
    });
  } catch (error) {
    debitRefusedSubprogramAttempt(ctx, options.parentPlan, {
      parentRun,
      operation: options.request.operation,
    });
    const fields = { childRunId, reason: messageOf(error) };
    const receipt = buildSubprogramReceipt(options.request, "loopSpawnFailed", { childRunId, fields });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
  const receipt = buildSubprogramReceipt(options.request, "loopSpawned", {
    childRunId,
    fields: { childRunId, wakeKey },
  });
  const saved = commitReceipt(ctx, parentRun, { request: options.request, receipt });
  try {
    startBackgroundLoop(ctx, record);
  } catch (error) {
    ctx.reportError(error);
  }
  return saved;
}

async function executeCancelLoopAction(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly request: Request; readonly signal: AbortSignal },
): Promise<Receipt> {
  const args = decodeRequestArguments(options.request);
  const childRunId = readStringField(args, "childRunId").trim();
  if (childRunId.length === 0) {
    const receipt = buildSubprogramReceipt(options.request, "loopCancelFailed", {
      childRunId,
      fields: { childRunId, reason: "Expected childRunId for cancelLoop" },
    });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
  const existing = ctx.loops.read(childRunId);
  const isForeignLoop =
    existing !== undefined && !isLoopControlledBy(ctx, childRunId, { callerRun: parentRun });
  const isForeignRun = existing === undefined && isRunIdTakenAnywhere(ctx, childRunId);
  if (isForeignLoop || isForeignRun) {
    const receipt = buildSubprogramReceipt(options.request, "loopCancelFailed", {
      childRunId,
      fields: { childRunId, reason: `Loop ${childRunId} does not belong to ${parentRun}` },
    });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
  if (existing !== undefined) {
    await closeLoopSubtree(ctx, childRunId, { signal: options.signal, shouldIncludeRoot: true });
  }
  const receipt = buildSubprogramReceipt(options.request, "loopCancelled", {
    childRunId,
    fields: { childRunId },
  });
  return commitReceipt(ctx, parentRun, { request: options.request, receipt });
}

export type { LoopActionExecutor };
export { executeCancelLoopAction, executeSpawnLoopAction, executeSyncRunAction, startBackgroundLoop };
