import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import type { Command } from "./program-router.ts";
import { applyRunInput, currentRow, type SettlementContext } from "./run-settlement.ts";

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
