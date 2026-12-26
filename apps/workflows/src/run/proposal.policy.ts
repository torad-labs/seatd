import type { Controller, Duty, Fields } from "@seatd/workflow/reactions";
import { choose } from "@seatd/workflow/requirements";
import { validOutput } from "@seatd/workflow/verify";
import type { Admission, Cut, Receipt, Request } from "./reactions.types.ts";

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
function fingerprint(payload: string, ticket: Admission["ticket"]): string {
  let bytes = payload;
  if (ticket) {
    bytes = JSON.stringify([payload, ticket]);
  }
  return Bun.CryptoHasher.hash("sha256", bytes, "hex");
}

function issue(admission: Admission, before: Cut, options: IssueOptions): Cut {
  const { binding, version, input, ticket } = admission;
  const { seq, id, action, after } = options;
  const state = { ...before.state, subject: input };
  const dependencies = before.proofs
    ?.filter((proof, index) => index === 0 || after.includes(proof.id))
    .map((proof) => ({ id: proof.id, cause: proof.cause, application: proof.receipt.application }));
  const payload = JSON.stringify({
    subject: state.subject,
    arguments: options.arguments,
    prior: before.assessments?.at(-1)?.application,
    dependencies,
    evidence: before.frontier?.consumed,
  });
  let family = "check";
  if (options.arguments !== undefined) {
    family = action;
  }
  const request: Request = {
    run: admission.run ?? binding.realm.run,
    operation: JSON.stringify([admission.objective.contract?.scope ?? "root", before.cause, id, 0]),
    binding,
    action,
    payload,
    fingerprint: fingerprint(payload, ticket),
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

function resolve(rule: Controller, values: Fields): Exclude<Controller["intent"], { kind: "choose" }> {
  const { intent } = rule;
  if (intent.kind !== "choose") {
    return intent;
  }
  if (values[intent.field] === true) {
    return intent.yes;
  }
  return intent.no;
}

function propose(admission: Admission, before: Cut, options: { rule: Controller; seq: number }): Cut {
  const { rule, seq } = options;
  const { plan } = admission;
  const reducer = plan.reducers?.[before.event];
  const fields = before.receipt?.fields ?? { subject: admission.input };
  const values = Object.freeze({ ...before.values, ...project(fields, reducer?.patch ?? {}) });
  const intent = resolve(rule, values);
  const next: Cut = { ...before, values, ...(reducer && { reducer: reducer.id }), selected: rule.id };
  if (intent.kind === "request") {
    if (before.remaining <= (plan.objective.duties?.length ?? 0)) {
      return { ...next, phase: "closed", disposition: "exhausted", owner: admission.principal };
    }
    return issue(admission, next, {
      seq,
      id: rule.id,
      action: intent.action,
      arguments: project(values, intent.reads),
      after: [],
    });
  }
  if (intent.disposition === "failure") {
    return { ...next, phase: "closed", disposition: "failure", owner: admission.principal };
  }
  if (before.event !== plan.objective.contract?.proof || !before.receipt) {
    throw new Error("Required evidence missing");
  }
  const remaining = plan.objective.duties?.length ?? 0;
  return settle(admission, { ...next, remaining, proof: before.receipt.application }, { seq, rule: rule.id });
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

export { issue, propose, settle, verifyOutcome };
