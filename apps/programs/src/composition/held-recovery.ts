import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { deterministicUuidV4 } from "../run/cluster-order.policy.ts";
import { heldToolStates } from "../run/held-tool-state.adapter.ts";
import { resetQuarantinedLease } from "../run/lease-reset.adapter.ts";
import type { HeldTool } from "../run/lifetime.types.ts";
import { notifyRetiredAncestors } from "./deferred-retirement.ts";
import type { HeldRecovery, RecoverOptions, StillHeld } from "./held-recovery.types.ts";
import { retireRun, type SettlementContext } from "./run-settlement.ts";
import { exclusiveTargets, heldTools } from "./settlement-record.ts";

const RECOVERY_STEP_MS = 12_000;
const STATE_LOOKUP_MS = 5000;
const SWEEP_MS = 30_000;

function heldRow(ctx: SettlementContext, run: string): Lifetime | undefined {
  const row = ctx.rows.read(run);
  if (row?.settled === true && row.isRetired === false && row.isRetiring !== true) {
    return row;
  }
}

function toolsOf(row: Lifetime): readonly HeldTool[] {
  const recorded = row.cleanupFault?.held ?? [];
  if (recorded.length > 0) {
    return recorded;
  }
  return heldTools(
    row,
    (row.plan.caps ?? []).map((cap) => cap.id),
  );
}

function reasonOf(row: Lifetime): string {
  return row.cleanupFault?.reason ?? row.fault ?? "its tools were not confirmed stopped";
}

/** Gives back the leases and workspace locks of a run whose tools are all stopped. */
async function giveBack(ctx: SettlementContext, row: Lifetime): Promise<void> {
  const limit = { deadline: Date.now() + RECOVERY_STEP_MS, signal: ctx.host.signal };
  const runId = deterministicUuidV4(["run", row.run]);
  const targets = exclusiveTargets(row);
  await Promise.all(
    targets.map(
      async ({ environmentId }) => await resetQuarantinedLease(ctx.root, environmentId, limit, runId),
    ),
  );
  for (const { environmentId } of targets) {
    ctx.rows.releaseWorkspaceLock(environmentId, row.run, true);
  }
}

function markRecovered(ctx: SettlementContext, run: string): void {
  ctx.store.db
    .transaction(() => {
      const latest = heldRow(ctx, run);
      if (latest) {
        ctx.rows.save({
          ...latest,
          isRetired: true,
          ...(latest.cleanupFault && { cleanupFault: { ...latest.cleanupFault, recoveredAt: Date.now() } }),
        });
      }
    })
    .immediate();
  notifyRetiredAncestors(ctx, run);
}

async function recoverHeldRun(
  ctx: SettlementContext,
  run: string,
  options: RecoverOptions,
): Promise<StillHeld | undefined> {
  const row = heldRow(ctx, run);
  if (!row) {
    return;
  }
  const lookup = { deadline: Date.now() + STATE_LOOKUP_MS, signal: ctx.host.signal };
  const tools = await heldToolStates(ctx.root, toolsOf(row), lookup);
  if (!options.isStopAllowed && tools.some((tool) => tool.state !== "gone")) {
    return { run, reason: reasonOf(row), tools };
  }
  try {
    const stopError = await retireRun(ctx, row, {
      deadline: Date.now() + RECOVERY_STEP_MS,
      minCleanupMs: RECOVERY_STEP_MS,
      isRecovery: true,
    });
    if (stopError !== undefined) {
      throw stopError;
    }
    await giveBack(ctx, row);
  } catch (error) {
    ctx.host.signal.throwIfAborted();
    return { run, reason: String(error), tools: tools.map((tool) => ({ ...tool, state: "unknown" })) };
  }
  markRecovered(ctx, run);
}

/**
 * One cleanup of a run at a time: a second request waits for the first to end, then looks again.
 * While the host lives it also looks by itself, so what a tool held comes free once the daemon has
 * seen the tool end, whether or not anyone asks for it.
 */
function createHeldRecovery(ctx: SettlementContext): HeldRecovery {
  const inFlight = new Map<string, Promise<unknown>>();
  function recover(run: string, options: RecoverOptions): Promise<StillHeld | undefined> {
    const prior = inFlight.get(run) ?? Promise.resolve();
    const next = prior.then(() => recoverHeldRun(ctx, run, options));
    // The caller gets what this cleanup answers or throws; the one after it only waits for its end.
    const ended = Promise.allSettled([next]).then(() => {
      if (inFlight.get(run) === ended) {
        inFlight.delete(run);
      }
    });
    inFlight.set(run, ended);
    return next;
  }
  async function sweep(): Promise<void> {
    await Promise.all(ctx.rows.held().map(async (row) => await recover(row.run, { isStopAllowed: false })));
  }
  const { signal } = ctx.host;
  const timer = setInterval(() => {
    sweep().catch((error: unknown) => {
      if (!signal.aborted) {
        ctx.host.failed?.(error);
      }
    });
  }, SWEEP_MS);
  timer.unref();
  signal.addEventListener("abort", () => clearInterval(timer));
  return { recover, sweep };
}

export { createHeldRecovery };
