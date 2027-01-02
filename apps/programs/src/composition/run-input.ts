import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { Cut, Request } from "../run/reactions.policy.ts";
import { outcome } from "./causal-inspection.ts";
import { callerTurn } from "./managed-caller.ts";
import { type Command, inputOf } from "./program-router.ts";
import type { CancelDisplacedAttachment } from "./run-host.types.ts";
import { currentRow, type SettlementContext, settleRun } from "./run-settlement.ts";

interface Context extends SettlementContext {
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
  recovering: Set<string>;
  cancelDisplacedAttachment?: CancelDisplacedAttachment;
}

// A replacement must win the journal fence before interrupting its own outstanding delivery.
// The batch client owns the run, not its provider or any other ticket.
function captureObservation(ctx: Context, id: string, fact: Observation): void {
  ctx.journal.capture(id, { input: { kind: "observe", fact }, at: Date.now() });
  if (ctx.journal.read(id).cut.invalidated !== undefined) {
    ctx.active.get(id)?.stop.abort();
  }
}

async function replaceActive(
  ctx: Context,
  id: string,
  resume: (row: Lifetime) => Promise<unknown>,
  target: {
    readonly prior: { stop: AbortController; result: Promise<unknown> };
    readonly displacedAttachment?: Request;
  },
): Promise<unknown> {
  const { prior, displacedAttachment } = target;
  prior.stop.abort();
  const tasks: Promise<unknown>[] = [prior.result];
  if (displacedAttachment !== undefined && ctx.cancelDisplacedAttachment !== undefined) {
    tasks.push(ctx.cancelDisplacedAttachment(displacedAttachment));
  }
  const [priorResult, cancelResult] = await Promise.allSettled(tasks);
  if (cancelResult?.status === "rejected") {
    throw cancelResult.reason;
  }
  if (priorResult?.status === "rejected") {
    throw priorResult.reason;
  }
  ctx.host.signal.throwIfAborted();
  const latest = currentRow(ctx, id);
  if (!(latest.cancelled || latest.settled || ctx.active.has(id))) {
    ctx.recovering.add(id);
  }
  return resume(latest);
}

function isParkedWhileQueued(ctx: Context, row: Lifetime, after: Cut): boolean {
  if (ctx.active.has(row.run)) {
    return true;
  }
  if (after.phase === "sent" && after.request?.attachment !== undefined) {
    return true;
  }
  return after.phase === "choosing" || callerTurn(row.plan, after);
}

function displacedAttachmentOf(before: Cut, after: Cut, isQueuedOnly: boolean): Request | undefined {
  if (
    !isQueuedOnly &&
    before.phase === "sent" &&
    before.request?.attachment !== undefined &&
    (after.phase !== "sent" || after.request?.operation !== before.request.operation)
  ) {
    return before.request;
  }
  return undefined;
}

function hasInterruptedWait(before: Cut, after: Cut, isQueuedOnly: boolean): boolean {
  if (before.phase !== "waiting" || isQueuedOnly) {
    return false;
  }
  if (after.phase !== "waiting") {
    return true;
  }
  return (
    before.timer?.status === "pending" &&
    (after.timer?.status !== "pending" || after.timer.id !== before.timer.id)
  );
}

interface AppliedInput {
  readonly updated: Lifetime;
  readonly after?: Cut;
  readonly displacedAttachment?: Request;
  readonly hasInterruptedWait?: boolean;
  readonly isQueuedOnly?: boolean;
}

function applyRunInput(ctx: SettlementContext, row: Lifetime, command: Command): AppliedInput {
  const { id } = command;
  const input = inputOf(command);
  if (input === undefined) {
    return { updated: row };
  }
  const before = ctx.journal.read(id);
  ctx.journal.commit(id, before.revision, { input, at: Date.now() });
  const after = ctx.journal.read(id).cut;
  if (input.kind !== "keyed") {
    ctx.host.changed(id);
    return {
      updated: row,
      ...(hasInterruptedWait(before.cut, after, false) && { hasInterruptedWait: true }),
    };
  }
  const isQueuedOnly = after.cause === before.cut.cause && after.phase === before.cut.phase;
  let updated = row;
  if (!isQueuedOnly) {
    updated = fenceSupersededEpoch(ctx.rows, row, after);
  }
  const displacedAttachment = displacedAttachmentOf(before.cut, after, isQueuedOnly);
  ctx.host.changed(id);
  return {
    updated,
    after,
    ...(displacedAttachment !== undefined && { displacedAttachment }),
    ...(hasInterruptedWait(before.cut, after, isQueuedOnly) && { hasInterruptedWait: true }),
    ...(isQueuedOnly && { isQueuedOnly: true }),
  };
}

function driveAfterInput(
  ctx: Context,
  row: Lifetime,
  applied: AppliedInput,
  resume: (row: Lifetime) => Promise<unknown>,
): Promise<unknown> {
  const {
    updated,
    after,
    displacedAttachment,
    hasInterruptedWait: isWaitInterrupted,
    isQueuedOnly,
  } = applied;
  if (isQueuedOnly === true && after !== undefined && isParkedWhileQueued(ctx, updated, after)) {
    return Promise.resolve(outcome(ctx, updated));
  }
  const prior = ctx.active.get(row.run);
  if (
    prior &&
    (updated.activeEpoch !== row.activeEpoch ||
      displacedAttachment !== undefined ||
      isWaitInterrupted === true)
  ) {
    return replaceActive(ctx, row.run, resume, {
      prior,
      ...(displacedAttachment !== undefined && { displacedAttachment }),
    });
  }
  if (displacedAttachment !== undefined && ctx.cancelDisplacedAttachment !== undefined) {
    return ctx.cancelDisplacedAttachment(displacedAttachment).then(() => resume(currentRow(ctx, row.run)));
  }
  return resume(updated);
}

function resumeInput(
  ctx: Context,
  row: Lifetime,
  command: Command,
  resume: (row: Lifetime) => Promise<unknown>,
): Promise<unknown> {
  if (command.observation) {
    captureObservation(ctx, command.id, command.observation);
  }
  return driveAfterInput(ctx, row, applyRunInput(ctx, row, command), resume);
}

function deliverBackgroundKeyed(
  ctx: Context,
  command: Command,
  options: { onCommitted(): void; resume(row: Lifetime): Promise<unknown> },
): void {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(command.id);
  if (
    row === undefined ||
    row.settled === true ||
    row.cancelled === true ||
    row.live === undefined ||
    ctx.journal.read(command.id).cut.phase === "closed"
  ) {
    options.onCommitted();
    return;
  }
  const applied = applyRunInput(ctx, row, command);
  options.onCommitted();
  void driveAfterInput(ctx, row, applied, options.resume).catch((error: unknown) => {
    if (!ctx.host.signal.aborted) {
      ctx.host.failed?.(error);
    }
  });
}

function recordRunFailure(
  ctx: {
    readonly rows: Endpoints;
    readonly host: { readonly signal: AbortSignal; changed(run: string): void };
  },
  id: string,
  options: { readonly error: unknown; readonly isBackground: boolean },
): void {
  ctx.host.signal.throwIfAborted();
  const latest = ctx.rows.read(id);
  if (latest === undefined) {
    throw new Error("Unknown endpoint");
  }
  ctx.rows.save({ ...latest, fault: String(options.error) });
  if (latest.live) {
    ctx.host.changed(id);
  }
  if (!options.isBackground) {
    throw options.error;
  }
}

async function finishLifetime(
  ctx: SettlementContext & {
    readonly renewals: Map<string, ReturnType<typeof setInterval>>;
    scheduleWake(id: string, when: number): void;
  },
  row: Lifetime,
  deadline: number,
): Promise<void> {
  if (ctx.host.signal.aborted) {
    return;
  }
  const { run: id, plan } = row;
  try {
    await settleRun(ctx, row, deadline);
  } finally {
    if (ctx.rows.read(id)?.settled) {
      clearInterval(ctx.renewals.get(id));
      ctx.renewals.delete(id);
    }
  }
  const latest = currentRow(ctx, id);
  if (!latest.settled && latest.live) {
    const { cut } = ctx.journal.read(id);
    if (cut.deadline === Number.MAX_SAFE_INTEGER && !plan.caps?.some((cap) => cap.kind === "daemon-stream")) {
      ctx.scheduleWake(id, cut.deadline);
    }
  }
}

export { captureObservation, deliverBackgroundKeyed, finishLifetime, recordRunFailure, resumeInput };
