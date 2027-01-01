import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { deterministicUuidV4 } from "../run/cluster-order.policy.ts";
import { resetQuarantinedLease } from "../run/lease-reset.adapter.ts";
import { abortableSleep } from "./deferred-retirement.ts";
import { collectSubtree, heldBelow } from "./held-below.ts";
import { createHeldRecovery } from "./held-recovery.ts";
import type { HeldRecovery, StandsBehind, StillHeld, WaitingOn } from "./held-recovery.types.ts";
import type { Command } from "./program-router.ts";
import type { SettlementContext } from "./run-settlement.ts";
import { exclusiveTargets } from "./settlement-record.ts";
import { subtreeRetirement } from "./subtree-retirement.ts";

const HOLD_POLL_MS = 1000;
const RESET_LEASE_MS = 10_000;

/** `take`: stop the tools that hold the workspace and take it. `wait`: go on as soon as it is free. */
type HeldChoice = Exclude<Command["onHeld"], "ask" | undefined>;

/** A workspace taken over from an earlier run, and why that run had not given it back. */
interface Took {
  readonly workspace: string;
  readonly run: string;
  readonly reason: string;
}

/** Internal starts have nobody to answer a question, so they wait. */
function heldChoice(command: Pick<Command, "onHeld">): Pick<StartOptions, "choice" | "isUnattended"> {
  if (command.onHeld === "ask") {
    return { choice: undefined, isUnattended: false };
  }
  if (command.onHeld === undefined) {
    return { choice: "wait", isUnattended: true };
  }
  return { choice: command.onHeld, isUnattended: false };
}

interface Cleared {
  readonly took: readonly Took[];
  readonly waitingOn: readonly WaitingOn[];
}

interface Holder {
  readonly run: string;
  readonly environmentId: string;
  readonly workspace: string;
}

/**
 * The earlier runs whose locks stand in the way of `row`. A run still at work is not one of them:
 * its lock is the ordinary answer to a second run in the same workspace.
 */
function holdersOf(ctx: SettlementContext, row: Lifetime): Holder[] {
  const found = new Map<string, Holder>();
  for (const target of exclusiveTargets(row)) {
    const locks = ctx.rows.conflictingWorkspaceLocks(target.environmentId, target.workspace, row.run);
    for (const lock of locks) {
      const holder = ctx.rows.read(lock.run);
      if (holder === undefined || (holder.settled === true && holder.isRetiring !== true)) {
        found.set(lock.environmentId, {
          run: lock.run,
          environmentId: lock.environmentId,
          workspace: lock.workspacePath || target.workspace,
        });
      }
    }
  }
  return [...found.values()];
}

const GONE_FROM_STORE = "the run that locked it is no longer in this store";

function reasonOf(holder: Lifetime | undefined): string {
  if (holder === undefined) {
    return GONE_FROM_STORE;
  }
  return holder.cleanupFault?.reason ?? holder.fault ?? "its cleanup did not finish";
}

async function clearHolder(
  ctx: SettlementContext,
  recovery: HeldRecovery,
  options: { readonly holder: Holder; readonly choice: HeldChoice | undefined },
): Promise<Cleared> {
  const { holder, choice } = options;
  const { run, workspace, environmentId } = holder;
  const row = ctx.rows.read(run);
  const took = { took: [{ workspace, run, reason: reasonOf(row) }], waitingOn: [] };
  if (row?.settled === true && row.isRetired === false) {
    const still = await recovery.recover(run, { isStopAllowed: choice === "take" });
    if (still) {
      return { took: [], waitingOn: [{ ...still, workspace }] };
    }
    return took;
  }
  // A retired run's lock is a leftover. No record says what the tool of a run that is gone from the
  // store does, so only an answer takes that one.
  if (row === undefined && choice !== "take") {
    return {
      took: [],
      waitingOn: [{ run, workspace, reason: GONE_FROM_STORE, tools: [], isAnswerNeeded: true }],
    };
  }
  const limit = { deadline: Date.now() + RESET_LEASE_MS, signal: ctx.host.signal };
  // Only that run's own quarantined lease: one another store's run left still requires a reset.
  await resetQuarantinedLease(ctx.root, environmentId, limit, deterministicUuidV4(["run", run]));
  ctx.rows.releaseWorkspaceLock(environmentId, run, true);
  return took;
}

function isUnstarted(row: Lifetime): boolean {
  return row.live === undefined && row.settled !== true && row.cancelled !== true;
}

async function clearHolds(
  ctx: SettlementContext,
  recovery: HeldRecovery,
  options: { readonly row: Lifetime; readonly choice: HeldChoice | undefined },
): Promise<Cleared> {
  const { row, choice } = options;
  const latest = ctx.rows.read(row.run);
  if (!(latest && isUnstarted(latest))) {
    return { took: [], waitingOn: [] };
  }
  const cleared = await Promise.all(
    holdersOf(ctx, row).map((holder) => clearHolder(ctx, recovery, { holder, choice })),
  );
  const took = cleared.flatMap((entry) => entry.took);
  const waitingOn = cleared.flatMap((entry) => entry.waitingOn);
  if (choice !== "wait" || waitingOn.every((entry) => entry.isAnswerNeeded === true)) {
    return { took, waitingOn };
  }
  await abortableSleep(ctx.host.signal, HOLD_POLL_MS);
  ctx.host.signal.throwIfAborted();
  const later = await clearHolds(ctx, recovery, options);
  return { took: [...took, ...later.took], waitingOn: later.waitingOn };
}

interface StartOptions {
  readonly choice: HeldChoice | undefined;
  /** Nobody can answer for this run. What only an answer frees then fails its start, with the lock's own error. */
  readonly isUnattended?: boolean;
  begin(from: Lifetime): Promise<unknown>;
}

function withFields(result: unknown, fields: Readonly<Record<string, unknown>>): unknown {
  if (!isObject(result)) {
    return result;
  }
  return { ...result, ...fields };
}

interface Holds extends HeldRecovery {
  /**
   * Starts `row` once nothing a failed cleanup left stands in its way. A tool proven gone is cleaned
   * up without a question. Otherwise, without a choice, answers what the run waits on and starts nothing.
   */
  start(row: Lifetime, options: StartOptions): Promise<unknown>;
  /** What stands in the way of a run that has not started, as far as the store alone says. */
  waitingOn(row: Lifetime): readonly StandsBehind[];
  /** The same, by the run's id. */
  behind(run: string): readonly StandsBehind[];
}

function settleAttachedBatches(store: WorkflowStore, attachedBatches: readonly string[]): void {
  const batches = new Batches(store);
  for (const batchId of attachedBatches) {
    const record = batches.read(batchId);
    if (record !== undefined) {
      for (const slot of record.slots) {
        if (slot.state === "queued") {
          batches.cancel(batchId, slot.id);
        } else if (slot.state === "quarantined" && subtreeRetirement(store, slot.run).isSubtreeRetired) {
          batches.finish(slot.run, { disposition: "uncertain", isQuarantined: false });
        }
      }
    }
  }
}

/** `take` on a run that has ended: stops what it and the runs under it left, and closes retired attached batch holds. */
async function takeSettled(
  ctx: SettlementContext,
  recovery: HeldRecovery,
  { row, begin }: { readonly row: Lifetime; readonly begin: StartOptions["begin"] },
): Promise<unknown> {
  const waitingOn: StillHeld[] = [];
  const rootStill = await recovery.recover(row.run, { isStopAllowed: true });
  if (rootStill !== undefined) {
    waitingOn.push(rootStill);
  }
  const subtree = collectSubtree(ctx.store, row.run);
  const descendants = new Set([
    ...subtree.runs.filter((run) => run !== row.run),
    ...heldBelow(ctx, row.run).map((below) => below.run),
  ]);
  const answers = await Promise.all(
    [...descendants].map((run) => recovery.recover(run, { isStopAllowed: true })),
  );
  for (const answer of answers) {
    if (answer !== undefined) {
      waitingOn.push(answer);
    }
  }
  settleAttachedBatches(ctx.store, subtree.attachedBatches);
  const result = await begin(ctx.rows.read(row.run) ?? row);
  if (waitingOn.length === 0) {
    return result;
  }
  return withFields(result, { waitingOn });
}

function standsBehind(ctx: SettlementContext, row: Lifetime): readonly StandsBehind[] {
  if (!isUnstarted(row)) {
    return [];
  }
  return holdersOf(ctx, row).map(({ run, workspace }) => {
    const holder = ctx.rows.read(run);
    return {
      run,
      workspace,
      reason: reasonOf(holder),
      ...(holder === undefined && { isAnswerNeeded: true }),
    };
  });
}

function createHolds(ctx: SettlementContext): Holds {
  const recovery = createHeldRecovery(ctx);
  const waits = new Map<string, Promise<Cleared>>();

  function clear(row: Lifetime, choice: HeldChoice | undefined): Promise<Cleared> {
    if (choice !== "wait") {
      return clearHolds(ctx, recovery, { row, choice });
    }
    const prior = waits.get(row.run);
    if (prior !== undefined) {
      return prior;
    }
    const next = clearHolds(ctx, recovery, { row, choice }).finally(() => waits.delete(row.run));
    waits.set(row.run, next);
    return next;
  }

  async function start(row: Lifetime, { choice, begin, isUnattended }: StartOptions): Promise<unknown> {
    if (choice === "take" && row.settled === true) {
      return await takeSettled(ctx, recovery, { row, begin });
    }
    if (!isUnstarted(row) || holdersOf(ctx, row).length === 0) {
      return await begin(row);
    }
    const { took, waitingOn } = await clear(row, choice);
    if (waitingOn.length > 0 && isUnattended !== true) {
      return { id: row.run, waitingOn };
    }
    const latest = ctx.rows.read(row.run);
    let from = latest ?? row;
    if (latest && isUnstarted(latest)) {
      // The run's own time starts when it can, not while it stood behind another run's tools.
      from = { ...from, started: Date.now() };
      ctx.rows.save(from);
    }
    const result = await begin(from);
    if (took.length === 0) {
      return result;
    }
    return withFields(result, { took });
  }

  function behind(run: string): readonly StandsBehind[] {
    const row = ctx.rows.read(run);
    if (row === undefined) {
      return [];
    }
    return standsBehind(ctx, row);
  }

  const waitingOn = (row: Lifetime): readonly StandsBehind[] => standsBehind(ctx, row);
  return { start, waitingOn, behind, ...recovery };
}

export type { Holds };
export { createHolds, heldChoice };
