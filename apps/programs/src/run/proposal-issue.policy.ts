import { governed, refusalFor, routeAction } from "@seatd/program/authority";
import { uncertifiedMonitors } from "@seatd/program/monitor";
import type { Duty, Fields } from "@seatd/program/reactions";
import { choose } from "@seatd/program/requirements";
import { validOutput } from "@seatd/program/schema";
import { initialRetryState, type RetrySchedule } from "./action-retry.policy.ts";
import { released } from "./finalizer.policy.ts";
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
  readonly retrySchedule?: RetrySchedule;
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
  return {
    ...base,
    ...released(base),
    phase: "closed",
    disposition: "failure",
    owner: admission.principal,
    rule: id,
    forbidden: proposed,
  };
}

function rebindRetriedReplySubmission(
  awakeables: Cut["awakeables"],
  priorRequest: Request | undefined,
  nextRequest: Request,
): Cut["awakeables"] {
  if (awakeables === undefined || priorRequest === undefined) {
    return awakeables;
  }
  let updated: Record<string, NonNullable<Cut["awakeables"]>[string]> | undefined;
  for (const [token, entry] of Object.entries(awakeables)) {
    if (
      entry.status === "pending" &&
      entry.submission?.operation === priorRequest.operation &&
      entry.submission.action === nextRequest.action
    ) {
      updated ??= { ...awakeables };
      updated[token] = { ...entry, submission: { ...entry.submission, operation: nextRequest.operation } };
    }
  }
  return updated ?? awakeables;
}

function resolveActiveRetry(
  admission: Admission,
  proposed: string,
  options: IssueOptions,
): RetrySchedule | undefined {
  if (options.attachment !== undefined) {
    return undefined;
  }
  return options.retrySchedule ?? initialRetryState(admission, proposed, options.arguments);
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
  const attempt = options.retrySchedule?.attempt ?? 0;
  const operation = [admission.objective.contract?.scope ?? "root", before.cause, id, attempt];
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
  const { receipt: _previous, retry: _priorRetry, ...cut } = before;
  const activeRetry = resolveActiveRetry(admission, proposed, options);
  const awakeables = rebindRetriedReplySubmission(cut.awakeables, before.request, request);
  return {
    ...cut,
    ...(awakeables !== undefined && { awakeables }),
    ...(activeRetry !== undefined && { retry: activeRetry }),
    phase: "committed",
    state,
    cause: seq,
    remaining: before.remaining - 1,
    rule: id,
    request,
  };
}

function closeSuccess(cut: Cut, rule: string): Cut {
  return {
    ...cut,
    ...released(cut),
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
      return {
        ...before,
        ...released(before),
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
