import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { Request } from "../run/reactions.policy.ts";
import type { Command } from "./program-router.ts";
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

function applyRunInput(
  ctx: SettlementContext,
  row: Lifetime,
  command: Command,
): { readonly updated: Lifetime; readonly displacedAttachment?: Request } {
  const { id, action } = command;
  if (action === "awakeable" && command.awakeable !== undefined) {
    const token = command.awakeable.callbackToken ?? command.awakeable.awakeableId;
    const { revision } = ctx.journal.read(id);
    ctx.journal.commit(id, revision, {
      input: { kind: "awake", token, payload: command.awakeable.payload },
      at: Date.now(),
    });
    ctx.host.changed(id);
    return { updated: row };
  }
  if (action === "keyed" && command.keyed !== undefined) {
    const { scope, key, event, eventId, payload } = command.keyed;
    const input = {
      kind: "keyed" as const,
      scope,
      key,
      event,
      ...(eventId !== undefined && { eventId }),
      payload,
    };
    const before = ctx.journal.read(id);
    ctx.journal.commit(id, before.revision, { input, at: Date.now() });
    const after = ctx.journal.read(id).cut;
    const fenced = fenceSupersededEpoch(ctx.rows.broker, row, after);
    let updated = row;
    if (fenced.epoch !== (row.activeEpoch ?? 1)) {
      updated = { ...row, activeEpoch: fenced.epoch, ...(fenced.capLives && { capLives: fenced.capLives }) };
      ctx.rows.save(updated);
    }
    let displacedAttachment: Request | undefined;
    if (
      before.cut.phase === "sent" &&
      before.cut.request?.attachment !== undefined &&
      (after.phase !== "sent" || after.request?.operation !== before.cut.request.operation)
    ) {
      displacedAttachment = before.cut.request;
    }
    ctx.host.changed(id);
    return { updated, ...(displacedAttachment !== undefined && { displacedAttachment }) };
  }
  return { updated: row };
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
  const { updated, displacedAttachment } = applyRunInput(ctx, row, command);
  const prior = ctx.active.get(id);
  if (prior && (updated.activeEpoch !== row.activeEpoch || displacedAttachment !== undefined)) {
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
