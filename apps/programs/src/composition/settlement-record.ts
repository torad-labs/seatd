import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { CleanupFault, HeldTool } from "../run/lifetime.types.ts";
import type { Cut } from "../run/reactions.types.ts";
import { resolveCapWorkspace } from "../run/workspace-target.service.ts";

interface RecordContext {
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
}

/** The tools of `row` named in `unstopped`, with what each may still hold. */
function heldTools(row: Lifetime, unstopped: readonly string[]): HeldTool[] {
  const { endpoint, caps } = row.plan;
  if (caps === undefined || caps.length === 0) {
    if (!endpoint) {
      return [];
    }
    return [{ tool: endpoint.template.id, ...(row.live && { seat: row.live.seat }) }];
  }
  return caps.flatMap((cap): HeldTool[] => {
    if (!unstopped.includes(cap.id) || cap.kind === "service" || cap.kind === "daemon-stream") {
      return [];
    }
    const live = row.capLives?.[cap.id];
    const held: HeldTool = { tool: cap.id, ...(live && "seat" in live && { seat: live.seat }) };
    if (cap.mode !== "exclusive") {
      return [held];
    }
    const { environmentId, workspacePath } = resolveCapWorkspace(cap, row.run);
    return [{ ...held, environmentId, workspace: workspacePath }];
  });
}

/**
 * A run that closed by itself and drained every finalizer has done its work. When only stopping
 * its tools then fails, it keeps its result and the failure is recorded beside it.
 */
function keepsResult(row: Lifetime, cut: Cut, options: { readonly isRetired: boolean }): boolean {
  return (
    !options.isRetired &&
    row.fault === undefined &&
    row.cancelled !== true &&
    cut.phase === "closed" &&
    cut.cleanup === "pending" &&
    cut.invalidated === undefined &&
    !(cut.finalizers ?? []).some((entry) => entry.status !== "drained")
  );
}

function cleanupFaultOf(error: unknown, held: readonly HeldTool[]): CleanupFault {
  return { reason: String(error), at: Date.now(), held };
}

interface SettlementOutcome {
  readonly isRetired: boolean;
  readonly cleanupError?: unknown;
  readonly isDeferred?: true;
  readonly held?: readonly HeldTool[];
}

interface CleanupInput {
  readonly kind: "settleCleanup";
  readonly result: "proven" | "failed";
  readonly isResultKept?: true;
}

function cleanupInput(fault: string | undefined, isResultKept: boolean): CleanupInput {
  if (isResultKept) {
    return { kind: "settleCleanup", result: "failed", isResultKept: true };
  }
  if (fault !== undefined) {
    return { kind: "settleCleanup", result: "failed" };
  }
  return { kind: "settleCleanup", result: "proven" };
}

/** Settles a run that had opened. True when a failed cleanup left the run its result. */
function persistLiveSettlement(ctx: RecordContext, finalRow: Lifetime, options: SettlementOutcome): boolean {
  const { run } = finalRow;
  const { cut, revision } = ctx.journal.read(run);
  const isResultKept = options.cleanupError !== undefined && keepsResult(finalRow, cut, options);
  let { fault } = finalRow;
  if (options.cleanupError !== undefined && !isResultKept) {
    fault = String(options.cleanupError);
  }
  if (!ctx.journal.commit(run, revision, { input: cleanupInput(fault, isResultKept), at: Date.now() })) {
    throw new Error("Endpoint changed during cleanup");
  }
  ctx.rows.save({
    ...finalRow,
    ...(fault !== undefined && { fault }),
    ...(isResultKept && { cleanupFault: cleanupFaultOf(options.cleanupError, options.held ?? []) }),
    isRetired: options.isRetired,
    settled: true,
  });
  return isResultKept;
}

export type { SettlementOutcome };
export { cleanupFaultOf, heldTools, persistLiveSettlement };
