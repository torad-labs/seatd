import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { resetQuarantinedLease } from "../run/lease-reset.adapter.ts";
import { abortableSleep } from "./deferred-retirement.ts";
import { createHeldRecovery } from "./held-recovery.ts";
import type { HeldRecovery, StillHeld } from "./held-recovery.types.ts";
import type { SettlementContext } from "./run-settlement.ts";
import { exclusiveTargets } from "./settlement-record.ts";

const HOLD_POLL_MS = 1000;
const RESET_LEASE_MS = 10_000;

/** `take`: stop the tools that hold the workspace and take it. `wait`: go on as soon as it is free. */
type HeldChoice = "take" | "wait";

/** A workspace a run needs that the failed cleanup of an earlier run still holds. */
interface WaitingOn extends StillHeld {
  readonly workspace: string;
}

/** A workspace taken over from an earlier run, and why that run had not given it back. */
interface Took {
  readonly workspace: string;
  readonly run: string;
  readonly reason: string;
}

/**
 * What a command says to do about a held workspace. A run inside a batch or under another run has
 * nobody at hand to answer, so it waits.
 */
function heldChoice(command: { readonly id: string; readonly onHeld?: HeldChoice }): HeldChoice | undefined {
  if (command.id.startsWith("batch:") || command.id.startsWith("child:")) {
    return command.onHeld ?? "wait";
  }
  return command.onHeld;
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

function reasonOf(holder: Lifetime | undefined): string {
  return holder?.cleanupFault?.reason ?? holder?.fault ?? "its cleanup did not finish";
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
    const reason = "the run that locked it is no longer in this store";
    return { took: [], waitingOn: [{ run, workspace, reason, tools: [] }] };
  }
  const limit = { deadline: Date.now() + RESET_LEASE_MS, signal: ctx.host.signal };
  await resetQuarantinedLease(ctx.root, environmentId, limit);
  ctx.rows.releaseWorkspaceLock(environmentId, run, true);
  return took;
}

function isUnstarted(row: Lifetime): boolean {
  return row.live === undefined && row.settled !== true && row.cancelled !== true;
}

function isWaitingToStart(ctx: SettlementContext, run: string): boolean {
  const latest = ctx.rows.read(run);
  return latest !== undefined && isUnstarted(latest);
}

async function clearHolds(
  ctx: SettlementContext,
  recovery: HeldRecovery,
  options: { readonly row: Lifetime; readonly choice: HeldChoice | undefined },
): Promise<Cleared> {
  const { row, choice } = options;
  if (!isWaitingToStart(ctx, row.run)) {
    return { took: [], waitingOn: [] };
  }
  const cleared = await Promise.all(
    holdersOf(ctx, row).map(async (holder) => await clearHolder(ctx, recovery, { holder, choice })),
  );
  const took = cleared.flatMap((entry) => entry.took);
  const waitingOn = cleared.flatMap((entry) => entry.waitingOn);
  if (waitingOn.length === 0 || choice !== "wait") {
    return { took, waitingOn };
  }
  await abortableSleep(ctx.host.signal, HOLD_POLL_MS);
  ctx.host.signal.throwIfAborted();
  const later = await clearHolds(ctx, recovery, options);
  return { took: [...took, ...later.took], waitingOn: later.waitingOn };
}

interface StartOptions {
  readonly choice: HeldChoice | undefined;
  begin(from: Lifetime): Promise<unknown>;
}

interface Holds extends HeldRecovery {
  /**
   * Starts `row` once nothing a failed cleanup left stands in its way. A tool proven gone is cleaned
   * up without a question. Otherwise, without a choice, answers what the run waits on and starts nothing.
   */
  start(row: Lifetime, options: StartOptions): Promise<unknown>;
  /** What stands in the way of a run that has not started, as far as the store alone says. */
  waitingOn(row: Lifetime): readonly Omit<WaitingOn, "tools">[];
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

  async function start(row: Lifetime, { choice, begin }: StartOptions): Promise<unknown> {
    if (!isUnstarted(row) || holdersOf(ctx, row).length === 0) {
      return await begin(row);
    }
    const { took, waitingOn } = await clear(row, choice);
    if (waitingOn.length > 0) {
      return { id: row.run, waitingOn };
    }
    let from = ctx.rows.read(row.run) ?? row;
    if (isWaitingToStart(ctx, row.run)) {
      // The run's own time starts when it can, not while it stood behind another run's tools.
      from = { ...from, started: Date.now() };
      ctx.rows.save(from);
    }
    const result = await begin(from);
    if (took.length === 0 || typeof result !== "object" || result === null || Array.isArray(result)) {
      return result;
    }
    return { ...result, took };
  }

  function standsBehind(row: Lifetime): readonly Omit<WaitingOn, "tools">[] {
    if (!isUnstarted(row)) {
      return [];
    }
    return holdersOf(ctx, row).map(({ run, workspace }) => ({
      run,
      workspace,
      reason: reasonOf(ctx.rows.read(run)),
    }));
  }

  return { start, waitingOn: standsBehind, recover: recovery.recover };
}

export type { HeldChoice, Holds, Took, WaitingOn };
export { createHolds, heldChoice };
