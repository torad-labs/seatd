import { isProofEvent } from "@seatd/program/reactions";
import { evalExpr } from "@seatd/workflow/expr-eval";
import { advanceMonitors } from "@seatd/workflow/monitor";
import type { Choice, Controller, ControllerIntent, Exit, Fields } from "@seatd/workflow/reactions";
import { matchesShape } from "@seatd/workflow/schema-match";
import { decide } from "./choice.policy.ts";
import { cancelAllAwakeables, drainFinalizers, pushFinalizers } from "./finalizer.policy.ts";
import {
  buildAwakeableCut,
  buildEmitStep,
  evalArguments,
  hasAwakeableProof,
  project,
} from "./microstep.policy.ts";
import { issue, settle } from "./proposal-issue.policy.ts";
import type { Admission, Cut, Receipt, Selection } from "./reactions.types.ts";
import { issueReply } from "./reply-handle.policy.ts";

function resolveIntent(intent: ControllerIntent, values: Fields, eventPayload: Fields): Exit | Choice {
  if (intent.kind !== "match") {
    return intent;
  }
  for (const branch of intent.branches) {
    if (
      branch.guard === undefined ||
      evalExpr(branch.guard, { state: values, event: eventPayload }) === true
    ) {
      return resolveIntent(branch.intent, values, eventPayload);
    }
  }
  throw new Error("No matching branch in guarded controller");
}

function applyChoice(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly rule: Controller;
    readonly choice: Choice;
    readonly seq: number;
    readonly eventPayload: Fields;
    readonly depth: number;
    readonly at?: number | undefined;
  },
): Cut {
  const { rule, choice, seq, eventPayload, depth, at } = options;
  if ("options" in choice) {
    const decision = decide(admission, next, {
      rule,
      seq,
      options: Object.keys(choice.options),
      ...(choice.defaultOption !== undefined && { defaultOption: choice.defaultOption }),
      contextKeys: choice.context,
      ...(choice.fromView && { view: eventPayload }),
    });
    if (decision.option === undefined) {
      return decision.cut;
    }
    const chosenExit = choice.options[decision.option];
    if (!chosenExit) {
      throw new Error(`Unknown choice option: ${decision.option}`);
    }
    return apply(admission, decision.cut, { seq, id: rule.id, intent: chosenExit, eventPayload, depth, at });
  }
  const decision = decide(admission, next, { rule, seq, field: choice.field });
  if (decision.option === undefined) {
    return decision.cut;
  }
  let branchExit = choice.no;
  if (decision.option === "yes") {
    branchExit = choice.yes;
  }
  return apply(admission, decision.cut, { seq, id: rule.id, intent: branchExit, eventPayload, depth, at });
}

function propose(
  admission: Admission,
  before: Cut,
  options: {
    readonly rule: Controller;
    readonly seq: number;
    readonly eventPayload?: Fields;
    readonly depth?: number;
    readonly at?: number | undefined;
  },
): Cut {
  const { rule, seq, at } = options;
  const depth = options.depth ?? 0;
  const reducer = admission.plan.reducers?.[before.event];
  const eventPayload = options.eventPayload ??
    before.eventPayload ??
    before.receipt?.fields ?? { subject: admission.input };
  const priorValues = Object.freeze({ ...(before.values ?? {}) });
  const patched: Record<string, Fields[string]> = {
    ...priorValues,
    ...project(eventPayload, reducer?.patch ?? {}),
  };
  for (const [key, expression] of Object.entries(reducer?.compute ?? {})) {
    patched[key] = evalExpr(expression, { state: priorValues, event: eventPayload });
  }
  const values = Object.freeze(patched);
  let { monitors } = before;
  if (admission.plan.specs?.length && before.monitors) {
    monitors = advanceMonitors(admission.plan.specs, before.monitors, {
      event: before.event,
      payload: eventPayload,
    });
  }
  const next: Cut & { values: Fields } = {
    ...before,
    values,
    ...(monitors !== undefined && { monitors }),
    ...(reducer && { reducer: reducer.id }),
    selected: rule.id,
  };
  const resolved = resolveIntent(rule.intent, values, eventPayload);
  if (resolved.kind === "choose") {
    return applyChoice(admission, next, { rule, choice: resolved, seq, eventPayload, depth, at });
  }
  return apply(admission, next, { seq, id: rule.id, intent: resolved, eventPayload, depth, at });
}

function selected(
  admission: Admission,
  cut: Cut & { selection: Selection; values: Fields },
  options: { readonly seq: number; readonly at?: number },
): Cut {
  const { seq, at } = options;
  const rule = admission.plan.bank[cut.event];
  if (!rule || typeof rule.intent === "string") {
    throw new Error("Missing policy rule");
  }
  const eventPayload = cut.eventPayload ?? cut.receipt?.fields ?? { subject: admission.input };
  const resolved = resolveIntent(rule.intent, cut.values, eventPayload);
  if (resolved.kind !== "choose") {
    throw new Error("Missing policy choice rule");
  }
  let chosenExit: Exit | undefined;
  if ("options" in resolved) {
    chosenExit = resolved.options[cut.selection.option];
  } else if (cut.selection.option === "yes" || cut.selection.option === "no") {
    chosenExit = resolved[cut.selection.option];
  }
  if (!chosenExit) {
    throw new Error(`Invalid policy option: ${cut.selection.option}`);
  }
  return apply(admission, cut, { seq, id: rule.id, intent: chosenExit, eventPayload, depth: 0, at });
}

function applyStop(
  admission: Admission,
  next: Cut & { values: Fields },
  options: { readonly seq: number; readonly id: string; readonly intent: Extract<Exit, { kind: "stop" }> },
): Cut {
  const { plan } = admission;
  if (options.intent.disposition === "failure" || options.intent.disposition === "exhausted") {
    const finalizers = drainFinalizers(next.finalizers);
    const awakeables = cancelAllAwakeables(next.awakeables);
    return {
      ...next,
      ...(finalizers !== undefined && { finalizers }),
      ...(awakeables !== undefined && { awakeables }),
      phase: "closed",
      disposition: options.intent.disposition,
      owner: admission.principal,
    };
  }
  const hasProof = Boolean(next.receipt) || Boolean(plan.specs?.length) || hasAwakeableProof(next);
  if (!isProofEvent(plan.objective.contract, next.event) || !hasProof) {
    throw new Error("Required evidence missing");
  }
  const remaining = plan.objective.duties?.length ?? 0;
  const proofRef = next.receipt?.application ?? `proof:${next.event}`;
  const proposal = {
    ...next,
    remaining,
    proof: proofRef,
    ...(options.intent.disposition === "graduated" && { requestedDisposition: "graduated" as const }),
  };
  return settle(admission, proposal, { seq: options.seq, rule: options.id });
}

function applyRequest(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly seq: number;
    readonly id: string;
    readonly at: number;
    readonly intent: Extract<Exit, { kind: "request" | "attach" }>;
    readonly eventPayload: Fields;
  },
): Cut {
  const { seq, id, intent, eventPayload } = options;
  if (next.remaining <= (admission.plan.objective.duties?.length ?? 0)) {
    const finalizers = drainFinalizers(next.finalizers);
    const awakeables = cancelAllAwakeables(next.awakeables);
    return {
      ...next,
      ...(finalizers !== undefined && { finalizers }),
      ...(awakeables !== undefined && { awakeables }),
      phase: "closed",
      disposition: "exhausted",
      owner: admission.principal,
    };
  }
  const run = admission.run ?? admission.binding.realm.run;
  const withCleanups = pushFinalizers(next, intent.onExit, {
    run,
    seq,
    values: next.values,
    eventPayload,
  });
  if (intent.kind === "request" && intent.reply) {
    return issueReply(admission, withCleanups, { seq, id, intent, at: options.at, eventPayload });
  }
  const args = evalArguments(intent.reads, intent.payload, { values: next.values, eventPayload });
  if (intent.kind === "request") {
    return issue(admission, withCleanups, { seq, id, action: intent.action, arguments: args, after: [] });
  }
  const producer = next.receipt?.request.operation;
  const attachment = { port: intent.port, ...(producer !== undefined && { producer }) };
  return issue(admission, withCleanups, { seq, id, action: intent.port, arguments: args, after: [], attachment });
}

function apply(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly seq: number;
    readonly id: string;
    readonly intent: Exit;
    readonly eventPayload?: Fields;
    readonly depth?: number;
    readonly at?: number | undefined;
  },
): Cut {
  const { seq, id, intent, at } = options;
  const depth = options.depth ?? 0;
  const eventPayload = options.eventPayload ??
    next.eventPayload ??
    next.receipt?.fields ?? { subject: admission.input };
  if (intent.kind === "emit") {
    const step = buildEmitStep(admission, next, { seq, id, intent, eventPayload, depth });
    return propose(admission, step.stepCut, {
      rule: step.controller,
      seq,
      eventPayload: step.frozenPayload,
      depth: depth + 1,
      at,
    });
  }
  if (intent.kind === "awakeable") {
    return buildAwakeableCut(admission, next, { seq, id, intent, eventPayload, at: at ?? 0 });
  }
  if (intent.kind === "attach" || intent.kind === "request") {
    return applyRequest(admission, next, { seq, id, intent, eventPayload, at: at ?? 0 });
  }
  const returned = intent.evidence === undefined ? undefined :
    evalExpr(intent.evidence, { state: next.values, event: eventPayload });
  return applyStop(admission, {
    ...next,
    ...(intent.label && { terminalLabel: intent.label }),
    ...(returned !== undefined && { returned }),
  }, { seq, id, intent });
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
  if (receipt.request.attachment && receipt.outcome === Object.keys(outcomes ?? {})[0]) {
    const proof = receipt.attachment;
    if (!proof?.settled || proof.status !== "success" || !proof.reference || !proof.digest || proof.epoch !== 1 || proof.child !== receipt.application ||
      (receipt.fields?.child !== undefined && receipt.fields.child !== proof.child)) {
      throw new Error("Expected the settled child and proof for this attachment");
    }
  }
  const schema = outcomes?.[receipt.outcome];
  const registry = { ...contract.schemas, ...admission.plan.schemas };
  if (
    !(schema && Object.hasOwn(outcomes, receipt.outcome) && matchesShape(schema, receipt.fields, registry))
  ) {
    throw new Error(`Unexpected outcome for ${receipt.request.action}`);
  }
}

export { apply, propose, selected, verifyOutcome };
