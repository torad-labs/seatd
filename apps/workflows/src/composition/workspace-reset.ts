import { resetQuarantinedLease } from "../run/lease-reset.adapter.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import type { SettlementContext } from "./endpoint-settlement.ts";

const RESET_LEASE_TIMEOUT_MS = 10_000;
async function resetWorkspace(
  ctx: SettlementContext,
  workspace: string,
): Promise<{ readonly workspace: string; readonly environmentId: string; readonly isCleared: boolean }> {
  const target = canonicalWorkspace(workspace);
  const leaseCleared = await resetQuarantinedLease(ctx.root, target.environmentId, {
    deadline: Date.now() + RESET_LEASE_TIMEOUT_MS,
    signal: ctx.host.signal,
  });
  const lockCleared = ctx.rows.resetWorkspaceLock(target.environmentId);
  return {
    workspace: target.workspacePath,
    environmentId: target.environmentId,
    isCleared: lockCleared || leaseCleared,
  };
}

export { resetWorkspace };
