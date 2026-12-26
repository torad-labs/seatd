import { routeAction } from "@seatd/workflow/authority";
import type { Controller, Duty, Fields } from "@seatd/workflow/reactions";
import { choose } from "@seatd/workflow/requirements";
import { validOutput } from "@seatd/workflow/verify";
import { decide } from "./choice.policy.ts";
import type { Admission, Cut, Receipt, Request, Selection } from "./reactions.types.ts";

function settle(admission: Admission, before: Cut, { seq, rule }: { seq: number; rule: string }): Cut {
  const { plan } = admission;
  if (!before.receipt || before.rule === undefined) {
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
  return { ...frozen, phase: "closed", rule, disposition: "success" };
}

interface IssueOptions extends Duty {
  readonly arguments?: Fields;
  seq: number;
}
function matchesReceipt(request: Cut["request"], receipt: unknown): boolean {
  if (
    !validOutput({ application: "string", outcome: "string", request: "object" }, receipt) ||
    receipt.application === "" ||
    receipt.outcome === "" ||
    Object.keys(receipt).some(
      (key) => !["application", "outcome", "request", "fields", "findings", "served"].includes(key),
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

const routedVersion = 5;

function issue(admission: Admission, before: Cut, options: IssueOptions): Cut {
  const { binding, version, input, ticket } = admission;
  const { seq, id, action: proposed } = options;
  const routed = admission.plan.version === routedVersion;
  const action = routeAction(admission.plan.objective, proposed);
  if (action === undefined) {
    const { request: _prior, ...base } = before;
    return {
      ...base,
      phase: "closed",
      disposition: "failure",
      owner: admission.principal,
      rule: id,
      forbidden: proposed,
    };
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
  const request: Request = {
    run: admission.run ?? binding.realm.run,
    operation: JSON.stringify(operation),
    binding,
    ...(routed && { proposed }),
    action,
    payload,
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

function project(fields: Fields, bindings: Readonly<Record<string, string>>): Fields {
  return Object.fromEntries(
    Object.entries(bindings).map(([target, source]) => {
      const value = fields[source];
      if (value === undefined) {
        throw new Error(`Missing declared input ${source}`);
      }
      return [target, value];
    }),
  );
}

type Exit = Exclude<Controller["intent"], { kind: "choose" }>;

function propose(admission: Admission, before: Cut, options: { rule: Controller; seq: number }): Cut {
  const { rule, seq } = options;
  const reducer = admission.plan.reducers?.[before.event];
  const fields = before.receipt?.fields ?? { subject: admission.input };
  const values = Object.freeze({ ...before.values, ...project(fields, reducer?.patch ?? {}) });
  const next = { ...before, values, ...(reducer && { reducer: reducer.id }), selected: rule.id };
  const { intent } = rule;
  if (intent.kind !== "choose") {
    return apply(admission, next, { seq, id: rule.id, intent });
  }
  const decision = decide(admission, next, { rule, seq, field: intent.field });
  if (decision.option === undefined) {
    return decision.cut;
  }
  return apply(admission, decision.cut, { seq, id: rule.id, intent: intent[decision.option] });
}

function selected(
  admission: Admission,
  cut: Cut & { selection: Selection; values: Fields },
  seq: number,
): Cut {
  const rule = admission.plan.bank[cut.event];
  if (!rule || typeof rule.intent === "string" || rule.intent.kind !== "choose") {
    throw new Error("Missing policy rule");
  }
  return apply(admission, cut, { seq, id: rule.id, intent: rule.intent[cut.selection.option] });
}

function apply(
  admission: Admission,
  next: Cut & { values: Fields },
  { seq, id, intent }: { seq: number; id: string; intent: Exit },
): Cut {
  const { plan } = admission;
  if (intent.kind === "request") {
    if (next.remaining <= (plan.objective.duties?.length ?? 0)) {
      return { ...next, phase: "closed", disposition: "exhausted", owner: admission.principal };
    }
    return issue(admission, next, {
      seq,
      id,
      action: intent.action,
      arguments: project(next.values, intent.reads),
      after: [],
    });
  }
  if (intent.disposition === "failure") {
    return { ...next, phase: "closed", disposition: "failure", owner: admission.principal };
  }
  if (next.event !== plan.objective.contract?.proof || !next.receipt) {
    throw new Error("Required evidence missing");
  }
  const remaining = plan.objective.duties?.length ?? 0;
  return settle(admission, { ...next, remaining, proof: next.receipt.application }, { seq, rule: id });
}

function verifyOutcome(admission: Admission, before: Cut, receipt: Receipt): void {
  const { contract } = admission.plan.objective;
  if (!contract || before.finish !== undefined) {
    if (
      receipt.fields !== undefined ||
      !(receipt.outcome === "check.passed" || receipt.outcome === "check.failed")
    ) {
      throw new Error("Conflicting application evidence");
    }
    return;
  }
  const outcomes = contract.effects[receipt.request.action]?.outcomes;
  const schema = outcomes?.[receipt.outcome];
  if (
    !(
      schema &&
      outcomes &&
      Object.hasOwn(outcomes, receipt.outcome) &&
      validOutput(schema, receipt.fields)
    ) ||
    Object.keys(receipt.fields).length !== Object.keys(schema).length
  ) {
    throw new Error(`Unexpected outcome for ${receipt.request.action}`);
  }
}

export { issue, matchesReceipt, propose, selected, settle, verifyOutcome };
