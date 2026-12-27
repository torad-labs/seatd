import { governed, refusalFor, routeAction } from "@seatd/program/authority";
import { uncertifiedMonitors } from "@seatd/workflow/monitor";
import type { Duty, Fields } from "@seatd/workflow/reactions";
import { choose } from "@seatd/workflow/requirements";
import { validOutput } from "@seatd/workflow/schema";
import { cancelAllAwakeables, drainFinalizers } from "./finalizer.policy.ts";
import { hasAwakeableProof } from "./microstep.policy.ts";
import type { Admission, Cut, Request } from "./reactions.types.ts";
import { ticketFor } from "./service-ticket.policy.ts";

// A request and the emits leading to it share one sequence. Keep the stack
// boundary only until authority and budget admission have both succeeded.
interface RequestCut extends Cut {
  readonly priorFinalizers?: NonNullable<Cut["finalizers"]>;
}

interface IssueOptions extends Duty {
  readonly attachment?: NonNullable<Request["attachment"]>;
  readonly arguments?: Fields;
  seq: number;
}

function matchesReceipt(request: Cut["request"], receipt: unknown): boolean {
  if (
    !validOutput({ application: "string", outcome: "string", request: "object" }, receipt) ||
    receipt.application === "" ||
    receipt.outcome === "" ||
    (!request?.attachment && "attachment" in receipt) ||
    Object.keys(receipt).some(
      (key) =>
        ![
          "application",
          "outcome",
          "request",
          "fields",
          "findings",
          "served",
          "attachment",
          "assisted",
        ].includes(key),
    ) ||
    JSON.stringify(request) !== JSON.stringify(receipt.request)
  ) {
    return false;
  }
  if (request?.ticket) {
    return receipt.served === request.ticket.revision;
  }
  return !("served" in receipt);
}

function fingerprint(payload: string, ticket: Admission["ticket"]): string {
  let bytes = payload;
  if (ticket) {
    bytes = JSON.stringify([payload, ticket]);
  }
  return Bun.CryptoHasher.hash("sha256", bytes, "hex");
}

function bodyOf(before: Cut, options: IssueOptions, input: string): string {
  const { after } = options;
  const dependencies = before.proofs
    ?.filter((proof, index) => index === 0 || after.includes(proof.id))
    .map((proof) => ({ id: proof.id, cause: proof.cause, application: proof.receipt.application }));
  return JSON.stringify({
    subject: input,
    arguments: options.arguments,
    prior: before.assessments?.at(-1)?.application,
    dependencies,
    evidence: before.frontier?.consumed,
  });
}

function forbiddenRequest(admission: Admission, before: RequestCut, options: IssueOptions): Cut {
  const { id, action: proposed } = options;
  const { request: _prior, priorFinalizers, ...armed } = before;
  const base = { ...armed, ...(priorFinalizers && { finalizers: priorFinalizers }) };
  const refusal = refusalFor(admission.plan.objective, proposed);
  if (refusal) {
    const { receipt: _receipt, finish: _finish, ...next } = base;
    return {
      ...next,
      phase: "answered",
      event: refusal.event,
      eventPayload: refusal.payload,
      rule: id,
      cause: options.seq,
      remaining: before.remaining - 1,
      forbidden: proposed,
    };
  }
  const finalizers = drainFinalizers(base.finalizers);
  const awakeables = cancelAllAwakeables(base.awakeables);
  return {
    ...base,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    phase: "closed",
    disposition: "failure",
    owner: admission.principal,
    rule: id,
    forbidden: proposed,
  };
}

function issue(admission: Admission, before: RequestCut, options: IssueOptions): Cut {
  const { binding, version, input } = admission;
  const { seq, id, action: proposed } = options;
  const routed = governed(admission.plan.objective);
  const action = routeAction(admission.plan.objective, proposed);
  if (action === undefined) {
    return forbiddenRequest(admission, before, options);
  }
  if (options.attachment && action !== options.attachment.port) {
    throw new Error("Cannot redirect attachment authority");
  }
  let ticket: Admission["ticket"];
  if (!options.attachment) {
    ticket = ticketFor(admission, action);
  }
  const state = { ...before.state, subject: input };
  const payload = bodyOf(before, options, input);
  let family = "check";
  if (options.arguments !== undefined) {
    family = action;
  }
  const operation = [admission.objective.contract?.scope ?? "root", before.cause, id, 0];
  let content = payload;
  if (routed) {
    operation.push(proposed, action);
    content = JSON.stringify([proposed, action, payload]);
  }
  if (options.attachment) {
    content = JSON.stringify([content, options.attachment]);
  }
  const request: Request = {
    run: admission.run ?? binding.realm.run,
    operation: JSON.stringify(operation),
    binding,
    ...(routed && { proposed }),
    action,
    payload,
    ...(options.attachment && { attachment: options.attachment }),
    fingerprint: fingerprint(content, ticket),
    inputVersion: version,
    family,
    ...(ticket && { ticket }),
  };
  const { receipt: _previous, ...cut } = before;
  return {
    ...cut,
    phase: "committed",
    state,
    cause: seq,
    remaining: before.remaining - 1,
    rule: id,
    request,
  };
}

function closeSuccess(cut: Cut, rule: string): Cut {
  const finalizers = drainFinalizers(cut.finalizers);
  const awakeables = cancelAllAwakeables(cut.awakeables);
  return {
    ...cut,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    phase: "closed",
    rule,
    disposition: cut.requestedDisposition ?? "success",
  };
}

function settle(admission: Admission, before: Cut, { seq, rule }: { seq: number; rule: string }): Cut {
  const { plan } = admission;
  if (plan.specs?.length) {
    const blocked = uncertifiedMonitors(plan.specs, before.monitors);
    if (blocked.length > 0) {
      throw new Error(`Settlement blocked by uncertified monitor(s): ${blocked.join(", ")}`);
    }
  }
  if (!before.receipt || before.rule === undefined) {
    const hasAltProof = Boolean(plan.specs?.length) || hasAwakeableProof(before);
    if (hasAltProof && (plan.objective.duties?.length ?? 0) === 0) {
      return closeSuccess(before, rule);
    }
    throw new Error("Missing proof");
  }
  const state = { ...before.state, result: before.receipt.outcome };
  const proofs = [
    ...(before.proofs ?? []),
    { id: before.rule, cause: before.cause, receipt: before.receipt },
  ];
  const frozen = { ...before, finish: before.finish ?? seq, proofs, state };
  const next = choose(plan.objective.duties ?? [], new Set(proofs.map((proof) => proof.id)));
  if (next) {
    return issue(admission, frozen, { ...next, seq });
  }
  if (before.remaining !== 0) {
    throw new Error("Unsatisfied settlement obligations");
  }
  return closeSuccess(frozen, rule);
}

function checkCriterion(
  admission: Admission,
  before: Cut,
  options: {
    readonly seq: number;
    readonly ruleId: string;
    readonly criterion: NonNullable<Admission["plan"]["objective"]["criterion"]>;
  },
): Cut {
  const { plan } = admission;
  const { seq, ruleId, criterion } = options;
  if (!before.receipt || before.rule === undefined) {
    throw new Error("Missing proof");
  }
  const assessments = [...(before.assessments ?? []), before.receipt];
  const { findings } = before.receipt;
  if (!(findings && criterion.fields.every((key) => findings[key] === true))) {
    if (assessments.length === criterion.limit) {
      const finalizers = drainFinalizers(before.finalizers);
      const awakeables = cancelAllAwakeables(before.awakeables);
      return {
        ...before,
        ...(finalizers !== undefined && { finalizers }),
        ...(awakeables !== undefined && { awakeables }),
        assessments,
        phase: "closed",
        disposition: "exhausted",
        owner: admission.principal,
      };
    }
    return issue(
      admission,
      { ...before, assessments },
      { seq, id: before.rule, action: plan.objective.action, after: [] },
    );
  }
  return settle(
    admission,
    { ...before, assessments, remaining: before.remaining - (criterion.limit - assessments.length) },
    { seq, rule: ruleId },
  );
}

export type { IssueOptions, RequestCut };
export { checkCriterion, issue, matchesReceipt, settle };
