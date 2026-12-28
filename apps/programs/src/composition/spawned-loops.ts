import type { ProgramPlan } from "@seatd/program/reactions";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { type SpawnedLoopRecord, SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { bareActionName } from "../run/endpoint-evidence.policy.ts";
import type { Receipt, Request } from "../run/reactions.types.ts";
import type { SubprogramRuntime } from "../run/subprogram.types.ts";
import type { BatchRunner } from "./batch-runner.ts";
import type { runCoordinator } from "./run-coordinator.ts";
import {
  executeCancelLoopAction,
  executeSpawnLoopAction,
  executeSyncRunAction,
  type LoopActionExecutor,
} from "./spawned-loop-actions.ts";
import {
  closeLoopSubtree,
  collectClosingRunIds,
  deliverLoopWake,
  retireLoopServices,
  subtreeOf,
} from "./spawned-loop-tree.ts";

interface SpawnedLoopsOptions {
  readonly managed: ReturnType<typeof runCoordinator>;
  readonly groups: BatchRunner;
  readonly signal: AbortSignal;
  failed(error: unknown): void;
}

function isRunSettledAndRetired(row: Lifetime | undefined): boolean {
  return row?.settled === true && row.isRetiring !== true;
}

class SpawnedLoops implements SubprogramRuntime {
  private readonly root: string;
  private readonly store: WorkflowStore;
  private readonly links: Links;
  private readonly loops: SpawnedLoopStore;
  private readonly rows: Endpoints;
  private readonly batches: Batches;
  private readonly journal: ReturnType<typeof reactions>;
  private readonly managed: ReturnType<typeof runCoordinator>;
  private readonly groups: BatchRunner;
  private readonly signal: AbortSignal;
  private readonly failed: (error: unknown) => void;
  private readonly settledWaiters = new Map<string, Set<() => void>>();
  private readonly closingLoops = new Map<string, Promise<void>>();
  private readonly wakingLoops = new Set<string>();

  constructor(store: WorkflowStore, root: string, options: SpawnedLoopsOptions) {
    this.root = root;
    this.store = store;
    this.links = new Links(store);
    this.loops = new SpawnedLoopStore(store);
    this.rows = new Endpoints(store);
    this.batches = new Batches(store);
    this.journal = reactions(store);
    this.managed = options.managed;
    this.groups = options.groups;
    this.signal = options.signal;
    this.failed = options.failed;
  }

  private actionContext(): LoopActionExecutor {
    return {
      root: this.root,
      store: this.store,
      links: this.links,
      loops: this.loops,
      rows: this.rows,
      batches: this.batches,
      journal: this.journal,
      managed: this.managed,
      groups: this.groups,
      notifySettledWaiters: (runId: string): void => this.notifySettledWaiters(runId),
      waitForRunSettled: (runId: string, signal: AbortSignal): Promise<void> =>
        this.waitForRunSettled(runId, signal),
      settleLoopOnce: (record: SpawnedLoopRecord, signal: AbortSignal): Promise<void> =>
        this.settleLoopOnce(record, signal),
      finishNaturalLoop: (record: SpawnedLoopRecord): Promise<void> => this.finishNaturalLoop(record),
      onRunChanged: (runId: string): void => this.onRunChanged(runId),
      reportError: (error: unknown): void => this.reportError(error),
    };
  }

  private reportError(error: unknown): void {
    if (!this.signal.aborted) {
      this.failed(error);
    }
  }

  lookupReceipt(parentRun: string, operation: string): Receipt | undefined {
    return this.loops.readReceipt(parentRun, operation);
  }

  onRunChanged(runId: string): void {
    if (this.signal.aborted || !isRunSettledAndRetired(this.rows.read(runId))) {
      return;
    }
    this.notifySettledWaiters(runId);
    const record = this.loops.read(runId);
    if (record !== undefined && !record.isBatch && record.kind === "loop" && record.state === "running") {
      void this.finishNaturalLoop(record).catch((error: unknown) => this.reportError(error));
    }
  }

  private notifySettledWaiters(runId: string): void {
    const callbacks = this.settledWaiters.get(runId);
    if (callbacks === undefined) {
      return;
    }
    this.settledWaiters.delete(runId);
    for (const callback of callbacks) {
      callback();
    }
  }

  private waitForRunSettled(runId: string, signal: AbortSignal): Promise<void> {
    if (isRunSettledAndRetired(this.rows.read(runId))) {
      return Promise.resolve();
    }
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let callbacks = this.settledWaiters.get(runId);
      if (callbacks === undefined) {
        callbacks = new Set();
        this.settledWaiters.set(runId, callbacks);
      }
      const onSettled = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        callbacks.delete(onSettled);
        reject(signal.reason);
      };
      callbacks.add(onSettled);
      signal.addEventListener("abort", onAbort, { once: true });
      if (isRunSettledAndRetired(this.rows.read(runId))) {
        callbacks.delete(onSettled);
        onSettled();
      }
    });
  }

  async closeChildrenOf(
    parentRun: string,
    options: { readonly signal: AbortSignal; readonly closingRuns?: ReadonlySet<string> },
  ): Promise<void> {
    const directChildren = this.loops.childrenOf([parentRun]);
    if (directChildren.length === 0) {
      return;
    }
    const ctx = this.actionContext();
    const allDescendants: SpawnedLoopRecord[] = [];
    const closeAt = async (index: number): Promise<void> => {
      const direct = directChildren[index];
      if (direct === undefined) {
        return;
      }
      allDescendants.push(...subtreeOf(ctx, direct.child, { shouldIncludeRoot: true }));
      await closeLoopSubtree(ctx, direct.child, {
        signal: options.signal,
        finalState: "cancelled",
        shouldIncludeRoot: true,
        ...(options.closingRuns !== undefined && { extraClosingRuns: options.closingRuns }),
      });
      return await closeAt(index + 1);
    };
    await closeAt(0);
    const closingRuns = collectClosingRunIds(this.batches, allDescendants, {
      ...(options.closingRuns !== undefined && { extra: options.closingRuns }),
    });
    await retireLoopServices(ctx, allDescendants, { signal: options.signal, closingRuns });
  }

  private settleLoopOnce(record: SpawnedLoopRecord, signal: AbortSignal): Promise<void> {
    const existing = this.closingLoops.get(record.child);
    if (existing !== undefined) {
      return existing;
    }
    const work = this.performSettleLoop(record, signal).finally(() => {
      this.closingLoops.delete(record.child);
    });
    this.closingLoops.set(record.child, work);
    return work;
  }

  private async performSettleLoop(record: SpawnedLoopRecord, signal: AbortSignal): Promise<void> {
    const ctx = this.actionContext();
    if (this.loops.read(record.child)?.state === "running") {
      await closeLoopSubtree(ctx, record.child, {
        signal,
        finalState: "cancelled",
        shouldIncludeRoot: false,
      });
      if (this.loops.read(record.child)?.state === "running") {
        this.loops.markState(record.child, "settled");
      }
    }
    const closingRuns = collectClosingRunIds(this.batches, [record]);
    await retireLoopServices(ctx, [record], { signal, closingRuns });
  }

  private async resumePendingWake(record: SpawnedLoopRecord): Promise<void> {
    if (this.signal.aborted || this.wakingLoops.has(record.child)) {
      return;
    }
    this.wakingLoops.add(record.child);
    const ctx = this.actionContext();
    try {
      await this.settleLoopOnce(record, this.signal);
      await deliverLoopWake(ctx, record, { signal: this.signal });
    } finally {
      this.wakingLoops.delete(record.child);
    }
  }

  private async finishNaturalLoop(record: SpawnedLoopRecord): Promise<void> {
    if (this.signal.aborted || this.loops.read(record.child)?.state !== "running") {
      return;
    }
    await this.settleLoopOnce(record, this.signal);
    if (this.loops.read(record.child)?.state === "settled") {
      await deliverLoopWake(this.actionContext(), record, { signal: this.signal });
    }
  }

  async executeAction(
    parentRun: string,
    parentPlan: ProgramPlan,
    options: { readonly request: Request; readonly signal: AbortSignal },
  ): Promise<Receipt | undefined> {
    const prior = this.lookupReceipt(parentRun, options.request.operation);
    if (prior !== undefined) {
      return prior;
    }
    const ctx = this.actionContext();
    const bare = bareActionName(options.request.action);
    if (bare === "run") {
      return await executeSyncRunAction(ctx, parentRun, { parentPlan, ...options });
    }
    if (bare === "spawnLoop") {
      return executeSpawnLoopAction(ctx, parentRun, { parentPlan, request: options.request });
    }
    if (bare === "cancelLoop") {
      return await executeCancelLoopAction(ctx, parentRun, options);
    }
    throw new Error(`Unsupported subprogram action ${options.request.action}`);
  }

  private restoreBackgroundLoop(record: SpawnedLoopRecord): void {
    if (record.isBatch) {
      const pending = this.groups.submit({ id: record.child, action: "reconcile" });
      if (pending !== undefined) {
        void pending.then(
          () => this.finishNaturalLoop(record),
          (error: unknown) => this.reportError(error),
        );
      }
      return;
    }
    if (isRunSettledAndRetired(this.rows.read(record.child))) {
      void this.finishNaturalLoop(record).catch((error: unknown) => this.reportError(error));
    }
  }

  restore(): void {
    const ctx = this.actionContext();
    for (const record of this.loops.openLoops()) {
      const parentRow = this.rows.read(record.parent);
      if (parentRow?.settled === true || parentRow?.cancelled === true) {
        void closeLoopSubtree(ctx, record.child, {
          signal: this.signal,
          finalState: "cancelled",
          shouldIncludeRoot: true,
          extraClosingRuns: new Set([record.parent]),
        }).catch((error: unknown) => this.reportError(error));
      } else if (record.kind === "loop") {
        this.restoreBackgroundLoop(record);
      }
    }
    for (const settledRecord of this.loops.pendingWakes()) {
      void this.resumePendingWake(settledRecord).catch((error: unknown) => this.reportError(error));
    }
  }
}

export { SpawnedLoops };
