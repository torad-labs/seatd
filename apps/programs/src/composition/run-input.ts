import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { Command } from "./program-router.ts";
import { currentRow, type SettlementContext } from "./run-settlement.ts";

interface Context extends SettlementContext {
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
  recovering: Set<string>;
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
  prior: { stop: AbortController; result: Promise<unknown> },
): Promise<unknown> {
  prior.stop.abort();
  await prior.result;
  ctx.host.signal.throwIfAborted();
  const latest = currentRow(ctx, id);
  if (!(latest.cancelled || latest.settled || ctx.active.has(id))) {
    ctx.recovering.add(id);
  }
  return resume(latest);
}

function applyRunInput(ctx: SettlementContext, row: Lifetime, command: Command): Lifetime {
  const { id, action } = command;
  if (action === "awakeable" && command.awakeable !== undefined) {
    const token = command.awakeable.callbackToken ?? command.awakeable.awakeableId;
    const { revision } = ctx.journal.read(id);
    ctx.journal.commit(id, revision, {
      input: { kind: "awake", token, payload: command.awakeable.payload },
      at: Date.now(),
    });
    ctx.host.changed(id);
    return row;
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
    ctx.journal.commit(id, ctx.journal.read(id).revision, { input, at: Date.now() });
    const fenced = fenceSupersededEpoch(ctx.rows.broker, row, ctx.journal.read(id).cut);
    let updated = row;
    if (fenced.epoch !== (row.activeEpoch ?? 1)) {
      updated = { ...row, activeEpoch: fenced.epoch, ...(fenced.capLives && { capLives: fenced.capLives }) };
      ctx.rows.save(updated);
    }
    ctx.host.changed(id);
    return updated;
  }
  return row;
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
  const updated = applyRunInput(ctx, row, command);
  const prior = ctx.active.get(id);
  if (prior && updated.activeEpoch !== row.activeEpoch) {
    return replaceActive(ctx, id, resume, prior);
  }
  return resume(updated);
}

export { captureObservation, resumeInput };
