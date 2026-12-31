import { expr } from "@seatd/program/expr";
import type { Controller, Fields, RequestIntent } from "@seatd/program/program";
import { mapInputReadsAndLiterals, roleMappingOptions } from "./organism-branch.policy.ts";
import { buildActionRequestRule, buildReviewAndArchitectRules } from "./organism-review.policy.ts";
import type { OrganismWiringSpec } from "./organism-state.policy.ts";

function roleRequestIntent(action: string, call: ReturnType<typeof mapInputReadsAndLiterals>): RequestIntent {
  return {
    kind: "request",
    action,
    reads: call.reads,
    ...(Object.keys(call.payload).length > 0 && { payload: call.payload }),
  };
}

function buildRouteToChildOrGate(
  spec: OrganismWiringSpec,
  initial: Fields,
): (id: string, when: string) => Controller {
  const { gate, branchPort } = spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, initial, roleMappingOptions(gate));
  const attachReads = { proposal: "childProposal", batch: "childBatch" };
  return (id: string, when: string): Controller => ({
    id,
    when,
    reads: [...new Set(["childProposal", "childBatch", ...gateCall.stateKeys])],
    attaches: [branchPort],
    requests: [gate.actionKey],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.gt(expr.len(expr.state("childProposal")), expr.lit(0)),
          intent: { kind: "attach", port: branchPort, reads: attachReads },
        },
        { intent: roleRequestIntent(gate.actionKey, gateCall) },
      ],
    },
  });
}

function buildTopologyProposedRule(spec: OrganismWiringSpec, initial: Fields): Controller {
  const { gate, architect, loopCap, branchPort } = spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, initial, roleMappingOptions(gate));
  const spawnAction = `${loopCap.id}.spawnLoop`;
  const attachReads = { proposal: "childProposal", batch: "childBatch" };
  return {
    id: "on-topology-proposed",
    when: architect.proposedOutcome,
    reads: [
      ...new Set([
        "loopProposal",
        "loopBatch",
        "pendingLoopId",
        "subject",
        "childProposal",
        "childBatch",
        ...gateCall.stateKeys,
      ]),
    ],
    requests: [spawnAction, gate.actionKey],
    attaches: [branchPort],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.and(
            expr.gt(expr.len(expr.state("loopProposal")), expr.lit(0)),
            expr.gt(expr.len(expr.state("pendingLoopId")), expr.lit(0)),
          ),
          intent: {
            kind: "request",
            action: spawnAction,
            reads: {
              childRunId: "pendingLoopId",
              subject: "subject",
              proposal: "loopProposal",
              batch: "loopBatch",
              wakeKey: "pendingLoopId",
            },
            payload: { wakeScope: expr.lit(spec.wakeScope), wakeEvent: expr.lit(spec.wakeEvent) },
          },
        },
        {
          guard: expr.gt(expr.len(expr.state("childProposal")), expr.lit(0)),
          intent: { kind: "attach", port: branchPort, reads: attachReads },
        },
        { intent: roleRequestIntent(gate.actionKey, gateCall) },
      ],
    },
  };
}

function buildGateCleanAndCancelRules(spec: OrganismWiringSpec, initial: Fields): readonly Controller[] {
  const { gate, examiner, loopCap } = spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, initial, roleMappingOptions(gate));
  const examCall = mapInputReadsAndLiterals(examiner.inputShape, initial, roleMappingOptions(examiner));
  const cancelAction = `${loopCap.id}.cancelLoop`;
  const routeAfterCancel = (id: string, when: string): Controller => ({
    id,
    when,
    reads: [...new Set(["afterCancelRoute", ...examCall.stateKeys, ...gateCall.stateKeys])],
    requests: [examiner.actionKey, gate.actionKey],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.eq(expr.state("afterCancelRoute"), expr.lit("exam")),
          intent: roleRequestIntent(examiner.actionKey, examCall),
        },
        { intent: roleRequestIntent(gate.actionKey, gateCall) },
      ],
    },
  });
  return [
    {
      id: "on-gate-clean",
      when: gate.cleanOutcome,
      reads: [...new Set(["activeLoopId", "isCleanExam", ...examCall.stateKeys, ...gateCall.stateKeys])],
      requests: [cancelAction, examiner.actionKey, gate.actionKey],
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.gt(expr.len(expr.state("activeLoopId")), expr.lit(0)),
            intent: { kind: "request", action: cancelAction, reads: { childRunId: "activeLoopId" } },
          },
          {
            guard: expr.state("isCleanExam"),
            intent: roleRequestIntent(examiner.actionKey, examCall),
          },
          { intent: roleRequestIntent(gate.actionKey, gateCall) },
        ],
      },
    },
    routeAfterCancel("on-loop-cancelled", "loopCancelled"),
    routeAfterCancel("on-loop-cancel-failed", "loopCancelFailed"),
  ];
}

function buildRefusalContinuationRule(
  id: string,
  when: string,
  options: { readonly spec: OrganismWiringSpec; readonly initial: Fields },
): Controller {
  const { gate, budget } = options.spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, options.initial, roleMappingOptions(gate));
  return {
    id,
    when,
    reads: [...new Set(["completedEras", ...gateCall.stateKeys])],
    requests: [gate.actionKey],
    stops: ["exhausted"],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.gte(expr.state("completedEras"), expr.lit(budget.maxEras)),
          intent: { kind: "stop", disposition: "exhausted" },
        },
        { intent: roleRequestIntent(gate.actionKey, gateCall) },
      ],
    },
  };
}

function buildCertifiedRule(spec: OrganismWiringSpec, initial: Fields): Controller {
  const { gate, examiner } = spec;
  const gateCall = mapInputReadsAndLiterals(gate.inputShape, initial, roleMappingOptions(gate));
  const maxErasLit = expr.lit(spec.budget.maxEras);
  return {
    id: "on-certified",
    when: examiner.certifiedOutcome,
    reads: [...new Set(["isPromoted", "isCleanExam", "isTargetMet", "completedEras", ...gateCall.stateKeys])],
    requests: [gate.actionKey],
    stops: ["graduated", "failure"],
    intent: {
      kind: "match",
      branches: [
        {
          guard: expr.and(
            expr.state("isPromoted"),
            expr.or(
              expr.state("isCleanExam"),
              expr.state("isTargetMet"),
              expr.gte(expr.state("completedEras"), maxErasLit),
            ),
          ),
          intent: { kind: "stop", disposition: "graduated" },
        },
        {
          guard: expr.gte(expr.state("completedEras"), maxErasLit),
          intent: { kind: "stop", disposition: "failure" },
        },
        { intent: roleRequestIntent(gate.actionKey, gateCall) },
      ],
    },
  };
}

function buildOrganismRules(spec: OrganismWiringSpec, initial: Fields): readonly Controller[] {
  const { gate, examiner } = spec;
  const routeToChildOrGate = buildRouteToChildOrGate(spec, initial);
  const rules: Controller[] = [
    buildActionRequestRule("check-fast-gate", "program.started", { role: gate, initial }),
    ...buildGateCleanAndCancelRules(spec, initial),
    ...buildReviewAndArchitectRules(spec, initial),
    buildTopologyProposedRule(spec, initial),
    routeToChildOrGate("on-loop-spawned", "loopSpawned"),
    routeToChildOrGate("on-loop-spawn-failed", "loopSpawnFailed"),
    buildActionRequestRule("on-loop-settled", spec.wakeEvent, { role: gate, initial }),
    buildActionRequestRule("certify-branch", "branchDone", { role: examiner, initial }),
    buildRefusalContinuationRule("on-branch-refused", "branchRefused", { spec, initial }),
    buildCertifiedRule(spec, initial),
  ];
  if (spec.hasSyncSubprogramRun) {
    rules.push(
      buildActionRequestRule("certify-subprogram", "subprogramCompleted", { role: examiner, initial }),
      buildRefusalContinuationRule("on-subprogram-failed", "subprogramFailed", { spec, initial }),
    );
  }
  return rules;
}

export { buildOrganismRules };
