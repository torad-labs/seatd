import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { CleanupFault, ExitFault, HeldTool } from "../run/lifetime.types.ts";
import type { Cut } from "../run/reactions.types.ts";
import { canonicalWorkspace, resolveCapWorkspace } from "../run/workspace-target.service.ts";
import { isExclusiveSharedSingle } from "./run-single.ts";

interface RecordContext {
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
}

interface ExclusiveTarget {
  readonly tool: string;
  readonly environmentId: string;
  readonly workspace: string;
}

/** Every workspace `row` takes for itself alone, by the tool that takes it. */
function exclusiveTargets(row: Lifetime): ExclusiveTarget[] {
  const { endpoint, caps } = row.plan;
  if (caps === undefined || caps.length === 0) {
    if (!(endpoint && isExclusiveSharedSingle(row, endpoint))) {
      return [];
    }
    const { environmentId, workspacePath } = canonicalWorkspace(endpoint.template.cwd);
    return [{ tool: endpoint.template.id, environmentId, workspace: workspacePath }];
  }
  return caps.flatMap((cap): ExclusiveTarget[] => {
    if (cap.kind === "service" || cap.kind === "daemon-stream" || cap.mode !== "exclusive") {
      return [];
    }
    const { environmentId, workspacePath } = resolveCapWorkspace(cap, row.run);
    return [{ tool: cap.id, environmentId, workspace: workspacePath }];
  });
}

function seatOf(row: Lifetime, tool: string): Pick<HeldTool, "seat" | "episode"> {
  let live: Lifetime["live"] | NonNullable<Lifetime["capLives"]>[string] = row.capLives?.[tool];
  if (row.plan.caps === undefined || row.plan.caps.length === 0) {
    ({ live } = row);
  }
  if (live && "seat" in live) {
    return { seat: live.seat, episode: live.episode };
  }
  return {};
}

/** The tools of `row` named in `unstopped`, with what each may still hold. */
function heldTools(row: Lifetime, unstopped: readonly string[]): HeldTool[] {
  const { endpoint, caps } = row.plan;
  const targets = exclusiveTargets(row);
  let tools = unstopped;
  if (caps === undefined || caps.length === 0) {
    tools = [];
    if (endpoint) {
      tools = [endpoint.template.id];
    }
  }
  return tools.flatMap((tool): HeldTool[] => {
    const cap = caps?.find((candidate) => candidate.id === tool);
    if (cap?.kind === "service" || cap?.kind === "daemon-stream") {
      return [];
    }
    const target = targets.find((candidate) => candidate.tool === tool);
    return [
      {
        tool,
        ...seatOf(row, tool),
        ...(target && { environmentId: target.environmentId, workspace: target.workspace }),
      },
    ];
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

/** What a run had closed with, when only its own exit steps then made it a failure. */
function exitFaultOf(row: Lifetime, cut: Cut, error: unknown): ExitFault | undefined {
  const steps = (cut.finalizers ?? [])
    .filter((entry) => entry.status !== "drained")
    .map(({ action }) => action);
  if (
    cut.pendingDisposition !== undefined &&
    steps.length > 0 &&
    row.fault === undefined &&
    row.cancelled !== true &&
    cut.invalidated === undefined
  ) {
    return { result: cut.pendingDisposition, steps, reason: String(error) };
  }
}

/**
 * What a run that lost its result ends with. When exit steps of its own were not confirmed, it names
 * them and how the cleanup ended; that end may be the step's own error or a failed stop of its tools.
 */
function closingError(ctx: RecordContext, run: string, cleanupError: unknown): unknown {
  const exit = ctx.rows.read(run)?.exitFault;
  if (!exit) {
    return cleanupError;
  }
  const steps = exit.steps.join(", ");
  const said = `${run} had closed with ${exit.result}, but its exit step ${steps} was not confirmed; its cleanup ended with: ${exit.reason}`;
  return new Error(said, { cause: cleanupError });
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
  let exitFault: ExitFault | undefined;
  if (options.cleanupError !== undefined && !isResultKept) {
    exitFault = exitFaultOf(finalRow, cut, options.cleanupError);
    fault = String(options.cleanupError);
  }
  if (!ctx.journal.commit(run, revision, { input: cleanupInput(fault, isResultKept), at: Date.now() })) {
    throw new Error("Endpoint changed during cleanup");
  }
  ctx.rows.save({
    ...finalRow,
    ...(fault !== undefined && { fault }),
    ...(isResultKept && { cleanupFault: cleanupFaultOf(options.cleanupError, options.held ?? []) }),
    ...(exitFault && { exitFault }),
    isRetired: options.isRetired,
    settled: true,
  });
  if (isResultKept) {
    ctx.rows.quarantineWorkspaceLocks(run);
  }
  return isResultKept;
}

export type { SettlementOutcome };
export { cleanupFaultOf, closingError, exclusiveTargets, heldTools, persistLiveSettlement };
