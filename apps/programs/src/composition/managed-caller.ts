import type { ProgramPlan } from "@seatd/program/reactions";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { matchesReceipt } from "../run/proposal-issue.policy.ts";
import type { Cut, Receipt } from "../run/reactions.policy.ts";
import { programStatus } from "../run/program-status.policy.ts";
import type { SettlementContext } from "./run-settlement.ts";

function callerTurn(plan: ProgramPlan, cut: Cut): boolean {
  return (cut.phase === "committed" || cut.phase === "sent") && cut.request !== undefined &&
    plan.objective.contract?.effects[cut.request.action]?.caller === true;
}

// Wake and recovery may park a committed request. Only the foreground caller
// winning the durable dispatch may receive it, never a coalesced second call.
function offerCaller(ctx: SettlementContext, row: Lifetime, result: unknown): unknown {
  const { run, plan } = row;
  if (!Object.values(plan.objective.contract?.effects ?? {}).some((effect) => effect.caller === true)) {
    return result;
  }
  ctx.host.signal.throwIfAborted();
  if (!ctx.rows.read(run)?.live) {
    return result;
  }
  const { cut, revision } = ctx.journal.read(run);
  if (!callerTurn(plan, cut) || !cut.request) {
    return result;
  }
  if (cut.phase === "sent") {
    return { cut, ...(cut.mode && programStatus(cut)) };
  }
  const at = Date.now();
  if (at >= cut.deadline) {
    ctx.host.changed(run);
    return { cut: ctx.journal.read(run).cut };
  }
  const claimed = ctx.journal.commit(run, revision, { input: { kind: "dispatch", binding: cut.request.binding }, at });
  if (!claimed) {
    return { cut: ctx.journal.read(run).cut };
  }
  ctx.host.changed(run);
  return { cut: claimed, dispatch: cut.request };
}

function acceptCaller(ctx: SettlementContext, row: Lifetime, receipt: Receipt): void {
  const { run, plan } = row;
  const request = receipt.request;
  if (!row.live || !request || plan.objective.contract?.effects[request.action]?.caller !== true) {
    throw new Error("Only the bound endpoint can supply application evidence");
  }
  const { revision, cut } = ctx.journal.read(run);
  const original = ctx.journal.history(run).entries.find((entry) =>
    entry.input.kind === "dispatch" && entry.cut.request?.operation === request.operation);
  if (!original || !matchesReceipt(original.cut.request, receipt)) {
    throw new Error("Conflicting caller application evidence");
  }
  const input = cut.phase === "sent" && cut.cause === original.seq
    ? { kind: "receipt" as const, receipt }
    : { kind: "lateReceipt" as const, dispatch: original.seq, receipt };
  if (!ctx.journal.commit(run, revision, { input, at: Date.now() })) {
    throw new Error("Caller receipt lost its journal revision");
  }
  ctx.host.changed(run);
}

export { acceptCaller, callerTurn, offerCaller };
