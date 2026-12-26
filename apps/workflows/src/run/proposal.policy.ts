import { evalExpr } from "@seatd/workflow/expr-eval";
import { advanceMonitors } from "@seatd/workflow/monitor";
import type { Choice, Controller, ControllerIntent, Exit, Fields } from "@seatd/workflow/reactions";
import { matchesShape } from "@seatd/workflow/schema-match";
import { validOutput } from "@seatd/workflow/verify";
import { decide } from "./choice.policy.ts";
import { drainFinalizers, pushFinalizers } from "./finalizer.policy.ts";
import {
  buildAwakeableCut,
  buildEmitStep,
  evalArguments,
  hasAwakeableProof,
  project,
} from "./microstep.policy.ts";
import { issue, settle } from "./proposal-issue.policy.ts";
import type { Admission, Cut, Receipt, Selection } from "./reactions.types.ts";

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
  },
): Cut {
  const { rule, choice, seq, eventPayload, depth } = options;
  if ("options" in choice) {
    const decision = decide(admission, next, {
      rule,
      seq,
      options: Object.keys(choice.options),
      ...(choice.defaultOption !== undefined && { defaultOption: choice.defaultOption }),
      contextKeys: choice.context,
    });
    if (decision.option === undefined) {
      return decision.cut;
    }
    const chosenExit = choice.options[decision.option];
    if (!chosenExit) {
      throw new Error(`Unknown choice option: ${decision.option}`);
    }
    return apply(admission, decision.cut, { seq, id: rule.id, intent: chosenExit, eventPayload, depth });
  }
  const decision = decide(admission, next, { rule, seq, field: choice.field });
  if (decision.option === undefined) {
    return decision.cut;
  }
  let branchExit = choice.no;
  if (decision.option === "yes") {
    branchExit = choice.yes;
  }
  return apply(admission, decision.cut, { seq, id: rule.id, intent: branchExit, eventPayload, depth });
}

function propose(
  admission: Admission,
  before: Cut,
  options: {
    readonly rule: Controller;
    readonly seq: number;
    readonly eventPayload?: Fields;
    readonly depth?: number;
  },
): Cut {
  const { rule, seq } = options;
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
    return applyChoice(admission, next, { rule, choice: resolved, seq, eventPayload, depth });
  }
  return apply(admission, next, { seq, id: rule.id, intent: resolved, eventPayload, depth });
}

function selected(
  admission: Admission,
  cut: Cut & { selection: Selection; values: Fields },
  seq: number,
): Cut {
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
  return apply(admission, cut, { seq, id: rule.id, intent: chosenExit, eventPayload, depth: 0 });
}

function applyStop(
  admission: Admission,
  next: Cut & { values: Fields },
  options: { readonly seq: number; readonly id: string; readonly intent: Extract<Exit, { kind: "stop" }> },
): Cut {
  const { plan } = admission;
  if (options.intent.disposition === "failure" || options.intent.disposition === "exhausted") {
    const finalizers = drainFinalizers(next.finalizers);
    return {
      ...next,
      ...(finalizers !== undefined && { finalizers }),
      phase: "closed",
      disposition: options.intent.disposition,
      owner: admission.principal,
    };
  }
  const hasProof = Boolean(next.receipt) || Boolean(plan.specs?.length) || hasAwakeableProof(next);
  if (next.event !== plan.objective.contract?.proof || !hasProof) {
    throw new Error("Required evidence missing");
  }
  const remaining = plan.objective.duties?.length ?? 0;
  const proofRef = next.receipt?.application ?? `proof:${next.event}`;
  return settle(admission, { ...next, remaining, proof: proofRef }, { seq: options.seq, rule: options.id });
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
  },
): Cut {
  const { seq, id, intent } = options;
  const depth = options.depth ?? 0;
  const eventPayload = options.eventPayload ??
    next.eventPayload ??
    next.receipt?.fields ?? { subject: admission.input };
  if (intent.kind === "emit") {
    const { stepCut, controller, frozenPayload } = buildEmitStep(admission, next, {
      seq,
      id,
      intent,
      eventPayload,
      depth,
    });
    return propose(admission, stepCut, {
      rule: controller,
      seq,
      eventPayload: frozenPayload,
      depth: depth + 1,
    });
  }
  if (intent.kind === "awakeable") {
    return buildAwakeableCut(admission, next, { seq, id, intent, eventPayload });
  }
  if (intent.kind === "attach") {
    const withCleanups = pushFinalizers(next, intent.onExit, { seq, values: next.values, eventPayload });
    const args = evalArguments(intent.reads, intent.payload, { values: next.values, eventPayload });
    return issue(admission, withCleanups, { seq, id, action: intent.port, arguments: args, after: [] });
  }
  if (intent.kind === "request") {
    if (next.remaining <= (admission.plan.objective.duties?.length ?? 0)) {
      const finalizers = drainFinalizers(next.finalizers);
      return {
        ...next,
        ...(finalizers !== undefined && { finalizers }),
        phase: "closed",
        disposition: "exhausted",
        owner: admission.principal,
      };
    }
    const withCleanups = pushFinalizers(next, intent.onExit, { seq, values: next.values, eventPayload });
    const args = evalArguments(intent.reads, intent.payload, { values: next.values, eventPayload });
    return issue(admission, withCleanups, { seq, id, action: intent.action, arguments: args, after: [] });
  }
  return applyStop(admission, next, { seq, id, intent });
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
  const registry = { ...contract.schemas, ...admission.plan.schemas };
  if (
    !(schema && Object.hasOwn(outcomes, receipt.outcome) && matchesShape(schema, receipt.fields, registry))
  ) {
    throw new Error(`Unexpected outcome for ${receipt.request.action}`);
  }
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

export { apply, matchesReceipt, propose, selected, verifyOutcome };
