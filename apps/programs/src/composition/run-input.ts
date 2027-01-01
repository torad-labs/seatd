import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { Cut, Request } from "../run/reactions.policy.ts";
import { outcome } from "./causal-inspection.ts";
import { callerTurn } from "./managed-caller.ts";
import { type Command, inputOf } from "./program-router.ts";
import type { CancelDisplacedAttachment } from "./run-host.types.ts";
import { currentRow, type SettlementContext } from "./run-settlement.ts";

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

function applyRunInput(
  ctx: SettlementContext,
  row: Lifetime,
  command: Command,
): {
  readonly updated: Lifetime;
  readonly after?: Cut;
  readonly displacedAttachment?: Request;
  readonly hasInterruptedTimer?: boolean;
  readonly isQueuedOnly?: boolean;
} {
  const { id } = command;
  const input = inputOf(command);
  if (input === undefined) {
    return { updated: row };
  }
  const before = ctx.journal.read(id);
  const hadPendingTimer = before.cut.phase === "waiting" && before.cut.timer?.status === "pending";
  const beforeTimerId = before.cut.timer?.id;
  ctx.journal.commit(id, before.revision, { input, at: Date.now() });
  if (input.kind !== "keyed") {
    ctx.host.changed(id);
    return { updated: row, ...(hadPendingTimer && { hasInterruptedTimer: true }) };
  }
  const after = ctx.journal.read(id).cut;
  const isQueuedOnly = after.cause === before.cut.cause && after.phase === before.cut.phase;
  let updated = row;
  if (!isQueuedOnly) {
    updated = fenceSupersededEpoch(ctx.rows, row, after);
  }
  let displacedAttachment: Request | undefined;
  if (
    !isQueuedOnly &&
    before.cut.phase === "sent" &&
    before.cut.request?.attachment !== undefined &&
    (after.phase !== "sent" || after.request?.operation !== before.cut.request.operation)
  ) {
    displacedAttachment = before.cut.request;
  }
  ctx.host.changed(id);
  return {
    updated,
    after,
    ...(displacedAttachment !== undefined && { displacedAttachment }),
    ...(hadPendingTimer &&
      (after.phase !== "waiting" ||
        after.timer?.status !== "pending" ||
        after.timer.id !== beforeTimerId) && {
        hasInterruptedTimer: true,
      }),
    ...(isQueuedOnly && { isQueuedOnly: true }),
  };
}

function resumeInput(
  ctx: Context,
  row: Lifetime,
  command: Command,
  resume: (row: Lifetime) => Promise<unknown>,
): Promise<unknown> {
  const { id } = command;
  if (command.observation) {
    captureObservation(ctx, id, command.observation);
  }
  const { updated, after, displacedAttachment, hasInterruptedTimer, isQueuedOnly } = applyRunInput(
    ctx,
    row,
    command,
  );
  if (isQueuedOnly === true && after !== undefined && isParkedWhileQueued(ctx, updated, after)) {
    return Promise.resolve(outcome(ctx, updated));
  }
  const prior = ctx.active.get(id);
  if (
    prior &&
    (updated.activeEpoch !== row.activeEpoch ||
      displacedAttachment !== undefined ||
      hasInterruptedTimer === true)
  ) {
    return replaceActive(ctx, id, resume, {
      prior,
      ...(displacedAttachment !== undefined && { displacedAttachment }),
    });
  }
  if (displacedAttachment !== undefined && ctx.cancelDisplacedAttachment !== undefined) {
    return ctx.cancelDisplacedAttachment(displacedAttachment).then(() => resume(currentRow(ctx, id)));
  }
  return resume(updated);
}

export { captureObservation, resumeInput };
