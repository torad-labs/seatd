import type { ProgramPlan } from "@seatd/program/reactions";
import type { SpawnedLoopRecord } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { Receipt, Request } from "../run/reactions.types.ts";
import {
  buildSubprogramReceipt,
  compileSubprogramProposal,
  decodeRequestArguments,
  errorReasonOf,
  readStringField,
  resolveChildRunId,
} from "./spawned-loop-proposal.ts";
import {
  closeLoopSubtree,
  collectClosingRunIds,
  isLoopControlledBy,
  type LoopTreeContext,
  retireLoopServices,
  summaryForLoop,
} from "./spawned-loop-tree.ts";

interface LoopActionExecutor extends LoopTreeContext {
  waitForRunSettled(runId: string, signal: AbortSignal): Promise<void>;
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

async function runOrReconcileChild(
  ctx: LoopActionExecutor,
  childRunId: string,
  options: {
    readonly compiled: ReturnType<typeof compileSubprogramProposal>;
    readonly subject: string;
    readonly signal: AbortSignal;
  },
): Promise<void> {
  const { compiled, signal, subject } = options;
  if (compiled.batch === undefined) {
    if (ctx.rows.read(childRunId) === undefined) {
      await ctx.managed.submit({
        id: childRunId,
        action: "run",
        plan: compiled.plan,
        subject,
      });
    }
    await ctx.waitForRunSettled(childRunId, signal);
    return;
  }
  if (ctx.batches.read(childRunId) === undefined) {
    await ctx.groups.submit({
      id: childRunId,
      action: "batch",
      plan: compiled.plan,
      batch: compiled.batch,
    });
    return;
  }
  await ctx.groups.submit({ id: childRunId, action: "reconcile" });
}

async function driveSyncRun(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: {
    readonly childRunId: string;
    readonly compiled: ReturnType<typeof compileSubprogramProposal>;
    readonly subject: string;
    readonly request: Request;
    readonly signal: AbortSignal;
  },
): Promise<Receipt> {
  const { childRunId, compiled, request, signal, subject } = options;
  await runOrReconcileChild(ctx, childRunId, { compiled, subject, signal });
  await closeLoopSubtree(ctx, childRunId, {
    signal,
    finalState: "cancelled",
    shouldIncludeRoot: false,
  });
  ctx.loops.markState(childRunId, "settled");
  const record = ctx.loops.read(childRunId);
  if (record === undefined) {
    throw new Error(`Missing subprogram record ${childRunId}`);
  }
  await retireLoopServices(ctx, [record], {
    signal,
    closingRuns: collectClosingRunIds(ctx.batches, [record]),
  });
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
  let compiled: ReturnType<typeof compileSubprogramProposal>;
  try {
    compiled = compileSubprogramProposal(options.parentPlan, {
      request: options.request,
      rawProposal: readStringField(args, "proposal"),
      rawBatch: readStringField(args, "batch"),
    });
  } catch (error) {
    const receipt = buildSubprogramReceipt(options.request, "subprogramFailed", {
      childRunId,
      fields: { childRunId, reason: errorReasonOf(error) },
    });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
  if (ctx.loops.read(childRunId) === undefined) {
    ctx.loops.register({
      child: childRunId,
      parent: parentRun,
      isBatch: compiled.batch !== undefined,
      wakeScope: "",
      wakeKey: "",
      wakeEvent: "",
      state: "running",
      plan: compiled.plan,
    });
  }
  return await driveSyncRun(ctx, parentRun, {
    childRunId,
    compiled,
    subject: readStringField(args, "subject"),
    request: options.request,
    signal: options.signal,
  });
}

function startBackgroundLoop(
  ctx: LoopActionExecutor,
  record: SpawnedLoopRecord,
  options: {
    readonly subject: string;
    readonly batch: ReturnType<typeof compileSubprogramProposal>["batch"];
  },
): void {
  if (options.batch !== undefined) {
    const pending = ctx.groups.submit({
      id: record.child,
      action: "batch",
      plan: record.plan,
      batch: options.batch,
    });
    if (pending !== undefined) {
      void pending.then(
        () => ctx.finishNaturalLoop(record),
        (error: unknown) => ctx.reportError(error),
      );
    }
    return;
  }
  const pending = ctx.managed.submit({
    id: record.child,
    action: "run",
    plan: record.plan,
    subject: options.subject,
  });
  if (pending !== undefined) {
    void pending.then(
      () => ctx.onRunChanged(record.child),
      (error: unknown) => ctx.reportError(error),
    );
  }
}

function executeSpawnLoopAction(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly parentPlan: ProgramPlan; readonly request: Request },
): Receipt {
  const args = decodeRequestArguments(options.request);
  const childRunId = resolveChildRunId(readStringField(args, "childRunId"), "loop", {
    parentRun,
    operation: options.request.operation,
  });
  const wakeKey = readStringField(args, "wakeKey") || childRunId;
  try {
    const compiled = compileSubprogramProposal(options.parentPlan, {
      request: options.request,
      rawProposal: readStringField(args, "proposal"),
      rawBatch: readStringField(args, "batch"),
    });
    if (ctx.loops.read(childRunId) !== undefined) {
      throw new Error(`Subprogram run ID ${childRunId} exists`);
    }
    const record: SpawnedLoopRecord = {
      child: childRunId,
      parent: parentRun,
      isBatch: compiled.batch !== undefined,
      wakeScope: readStringField(args, "wakeScope"),
      wakeKey,
      wakeEvent: readStringField(args, "wakeEvent"),
      state: "running",
      plan: compiled.plan,
    };
    ctx.loops.register(record);
    startBackgroundLoop(ctx, record, { subject: readStringField(args, "subject"), batch: compiled.batch });
    const receipt = buildSubprogramReceipt(options.request, "loopSpawned", {
      childRunId,
      fields: { childRunId, wakeKey },
    });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  } catch (error) {
    if (ctx.loops.read(childRunId)?.state === "running") {
      ctx.loops.markState(childRunId, "failed");
    }
    const receipt = buildSubprogramReceipt(options.request, "loopSpawnFailed", {
      childRunId,
      fields: { childRunId, reason: errorReasonOf(error) },
    });
    return commitReceipt(ctx, parentRun, { request: options.request, receipt });
  }
}

async function executeCancelLoopAction(
  ctx: LoopActionExecutor,
  parentRun: string,
  options: { readonly request: Request; readonly signal: AbortSignal },
): Promise<Receipt> {
  const args = decodeRequestArguments(options.request);
  const childRunId = readStringField(args, "childRunId").trim();
  if (childRunId.length === 0) {
    throw new Error("Expected childRunId for cancelLoop");
  }
  const existing = ctx.loops.read(childRunId);
  if (existing !== undefined && !isLoopControlledBy(ctx, childRunId, { callerRun: parentRun })) {
    throw new Error(`Loop ${childRunId} does not belong to ${parentRun}`);
  }
  if (existing !== undefined) {
    await closeLoopSubtree(ctx, childRunId, {
      signal: options.signal,
      finalState: "cancelled",
      shouldIncludeRoot: true,
    });
  }
  const receipt = buildSubprogramReceipt(options.request, "loopCancelled", {
    childRunId,
    fields: { childRunId },
  });
  return commitReceipt(ctx, parentRun, { request: options.request, receipt });
}

export type { LoopActionExecutor };
export { executeCancelLoopAction, executeSpawnLoopAction, executeSyncRunAction };
