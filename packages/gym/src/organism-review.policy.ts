import { expr } from "@seatd/program/expr";
import { type Controller, type Expr, type Fields, type Reducer, reduce } from "@seatd/program/program";
import {
  mapInputReadsAndLiterals,
  type ResolvedRoleAction,
  roleMappingOptions,
} from "./organism-branch.policy.ts";
import type { OrganismWiringSpec } from "./organism-state.policy.ts";
import type { ReviewAuditInput } from "./review.types.ts";
import { buildAuditRequestArgs, SCALAR_INPUT_KEYS } from "./review-rules.policy.ts";

function buildActionRequestRule(
  id: string,
  when: string,
  options: { readonly role: ResolvedRoleAction; readonly initial: Fields },
): Controller {
  const { reads, payload, stateKeys } = mapInputReadsAndLiterals(
    options.role.inputShape,
    options.initial,
    roleMappingOptions(options.role),
  );
  return {
    id,
    when,
    ...(stateKeys.length > 0 && { reads: stateKeys }),
    requests: [options.role.actionKey],
    intent: {
      kind: "request",
      action: options.role.actionKey,
      reads,
      ...(Object.keys(payload).length > 0 && { payload }),
    },
  };
}

function buildReviewReducers(review: NonNullable<OrganismWiringSpec["review"]>): readonly Reducer[] {
  const reducers: Reducer[] = [
    reduce(
      { id: "record-review-completed", when: review.unit.completedEvent },
      {
        reviewStatus: "status",
        reviewVerdict: "verdict",
        reviewCause: "cause",
        reviewProposedChange: "proposedChange",
        reviewPredictedResult: "predictedResult",
        hasNoChange: "isNoChange",
      },
    ),
    reduce(
      { id: "record-review-skipped", when: review.unit.skippedEvent },
      { reviewStatus: "status" },
      {
        compute: {
          reviewVerdict: expr.lit(""),
          reviewProposedChange: expr.lit(""),
          hasNoChange: expr.lit(false),
        },
      },
    ),
  ];
  if (review.skipExpansionVerdicts.length > 0 || review.shouldSkipOnNoChange) {
    reducers.push(
      reduce(
        { id: "advance-on-skipped-expansion", when: "reviewExpansionSkipped" },
        {},
        {
          compute: {
            completedEras: expr.add(expr.state("completedEras"), expr.lit(1)),
            era: expr.add(expr.state("era"), expr.lit(1)),
          },
        },
      ),
    );
  }
  return reducers;
}

function buildSkipReviewGuard(review: NonNullable<OrganismWiringSpec["review"]>): Expr | undefined {
  const skipGuards: Expr[] = [];
  for (const verdict of review.skipExpansionVerdicts) {
    skipGuards.push(expr.eq(expr.state("reviewVerdict"), expr.lit(verdict)));
  }
  if (review.shouldSkipOnNoChange) {
    skipGuards.push(expr.eq(expr.state("hasNoChange"), expr.lit(true)));
  }
  if (skipGuards.length === 0) {
    return undefined;
  }
  return expr.or(...skipGuards);
}

function buildPostReviewRouter(
  architect: OrganismWiringSpec["architect"],
  initial: Fields,
  shouldSkipExpr: Expr | undefined,
): (ruleId: string, whenEvent: string) => Controller {
  const archCall = mapInputReadsAndLiterals(architect.inputShape, initial, roleMappingOptions(architect));
  const invokeArch = {
    kind: "request" as const,
    action: architect.actionKey,
    reads: archCall.reads,
    ...(Object.keys(archCall.payload).length > 0 && { payload: archCall.payload }),
  };
  let intent: Controller["intent"] = invokeArch;
  if (shouldSkipExpr !== undefined) {
    intent = {
      kind: "match",
      branches: [
        { guard: shouldSkipExpr, intent: { kind: "emit", port: "reviewExpansionSkipped" } },
        { intent: invokeArch },
      ],
    };
  }
  return (ruleId: string, whenEvent: string): Controller => ({
    id: ruleId,
    when: whenEvent,
    reads: [...new Set([...archCall.stateKeys, "reviewVerdict", "hasNoChange"])],
    requests: [architect.actionKey],
    ...(shouldSkipExpr !== undefined && { emits: ["reviewExpansionSkipped"] }),
    intent,
  });
}

function buildSkipContinuationRule(spec: OrganismWiringSpec, initial: Fields): Controller {
  const { gate, examiner } = spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, initial, roleMappingOptions(gate));
  const examCall = mapInputReadsAndLiterals(examiner.inputShape, initial, roleMappingOptions(examiner));
  return {
    id: "continue-after-review-skip",
    when: "reviewExpansionSkipped",
    reads: [...new Set([...gateCall.stateKeys, ...examCall.stateKeys, "completedEras"])],
    requests: [gate.actionKey, examiner.actionKey],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.gte(expr.state("completedEras"), expr.lit(spec.budget.maxEras)),
          intent: {
            kind: "request",
            action: examiner.actionKey,
            reads: examCall.reads,
            ...(Object.keys(examCall.payload).length > 0 && { payload: examCall.payload }),
          },
        },
        {
          intent: {
            kind: "request",
            action: gate.actionKey,
            reads: gateCall.reads,
            ...(Object.keys(gateCall.payload).length > 0 && { payload: gateCall.payload }),
          },
        },
      ],
    },
  };
}

function buildReviewAndArchitectRules(spec: OrganismWiringSpec, initial: Fields): readonly Controller[] {
  const { gate, review, architect } = spec;
  if (review === undefined) {
    return [buildActionRequestRule("synthesize-on-stall", gate.stalledOutcome, { role: architect, initial })];
  }
  const auditAction = `${review.unit.id}.audit`;
  const auditReads: Partial<Record<keyof ReviewAuditInput, string>> = {};
  for (const key of SCALAR_INPUT_KEYS) {
    if (key !== "triggerEvent" && Object.hasOwn(initial, key)) {
      auditReads[key] = key;
    }
  }
  const auditArgs = buildAuditRequestArgs(review.unit.config, {
    when: gate.stalledOutcome,
    reads: auditReads,
  });
  const shouldSkipExpr = buildSkipReviewGuard(review);
  const routeAfterReview = buildPostReviewRouter(architect, initial, shouldSkipExpr);
  const rules: Controller[] = [
    {
      id: "audit-on-stall",
      when: gate.stalledOutcome,
      ...(auditArgs.stateKeys.length > 0 && { reads: auditArgs.stateKeys }),
      requests: [auditAction],
      intent: {
        kind: "request",
        action: auditAction,
        reads: auditArgs.reads,
        ...(Object.keys(auditArgs.payload).length > 0 && { payload: auditArgs.payload }),
      },
    },
    routeAfterReview("after-review-completed", review.unit.completedEvent),
    routeAfterReview("after-review-skipped", review.unit.skippedEvent),
  ];
  if (shouldSkipExpr !== undefined) {
    rules.push(buildSkipContinuationRule(spec, initial));
  }
  return rules;
}

export { buildActionRequestRule, buildReviewAndArchitectRules, buildReviewReducers };
