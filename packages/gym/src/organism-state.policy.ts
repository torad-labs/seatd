import { expr } from "@seatd/program/expr";
import {
  type Binding,
  type Controller,
  type Expr,
  type Fields,
  type Reducer,
  reduce,
  type Shape,
} from "@seatd/program/program";
import {
  buildBranchDoneReducer,
  defaultValueForFieldSchema,
  type ResolvedRoleAction,
} from "./organism-branch.policy.ts";
import type { ResolvedOrganismBudget } from "./organism-envelope.policy.ts";
import type { TrainingReviewUnit } from "./review.types.ts";

const LOOP_SETTLED_SHAPE: Shape = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
};

interface OrganismWiringSpec {
  readonly budget: ResolvedOrganismBudget;
  readonly branchPort: string;
  readonly branchOutcomeShape: Shape;
  readonly loopCap: Binding;
  readonly hasSyncSubprogramRun: boolean;
  readonly wakeScope: string;
  readonly wakeEvent: string;
  readonly gate: ResolvedRoleAction & { readonly cleanOutcome: string; readonly stalledOutcome: string };
  readonly review?: {
    readonly unit: TrainingReviewUnit;
    readonly skipExpansionVerdicts: readonly string[];
    readonly shouldSkipOnNoChange: boolean;
  };
  readonly architect: ResolvedRoleAction & { readonly proposedOutcome: string };
  readonly examiner: ResolvedRoleAction & { readonly certifiedOutcome: string };
}

function buildOrganismInitialState(extraInitial?: Fields, branchOutcomeShape?: Shape): Fields {
  const baseInitial: Fields = {
    subject: "",
    era: 1,
    completedEras: 0,
    lastScore: 0,
    isTargetMet: false,
    isCleanExam: false,
    afterCancelRoute: "gate",
    lastGap: "",
    triesPath: "",
    logsPath: "",
    dataPath: "",
    mlflowUri: "",
    historyPath: "",
    contextSummary: "",
    reviewStatus: "idle",
    reviewVerdict: "",
    reviewCause: "",
    reviewProposedChange: "",
    reviewPredictedResult: "",
    hasNoChange: false,
    childProposal: "",
    childBatch: "",
    loopProposal: "",
    loopBatch: "",
    pendingLoopId: "",
    activeLoopId: "",
    candidateLabel: "",
    lastChild: "",
    lastRefusal: "",
    refusalCount: 0,
    isPromoted: false,
    promotedCount: 0,
    graduatedPlaybook: [],
    playbookJson: "[]",
  };
  const branchDefaults: Record<string, Fields[string]> = {};
  for (const [field, fieldSchema] of Object.entries(branchOutcomeShape ?? {})) {
    const hasOverride = extraInitial !== undefined && Object.hasOwn(extraInitial, field);
    if (field !== "child" && !Object.hasOwn(baseInitial, field) && !hasOverride) {
      branchDefaults[field] = defaultValueForFieldSchema(fieldSchema, field);
    }
  }
  return { ...baseInitial, ...branchDefaults, ...extraInitial };
}

function eventStringOrEmpty(field: string, fallbackField?: string): Expr {
  const primary = expr.event(field);
  let candidate: Expr = primary;
  if (fallbackField !== undefined) {
    candidate = expr.if(expr.gt(expr.len(primary), expr.lit(0)), {
      whenTrue: primary,
      whenFalse: expr.event(fallbackField),
    });
  }
  return expr.if(expr.gt(expr.len(candidate), expr.lit(0)), {
    whenTrue: candidate,
    whenFalse: expr.lit(""),
  });
}

function buildGateAndArchitectReducers(spec: OrganismWiringSpec): readonly Reducer[] {
  const { gate, architect } = spec;
  const maxErasLit = expr.lit(spec.budget.maxEras);
  const isCleanFinal = expr.or(
    expr.eq(expr.event("isTargetMet"), expr.lit(true)),
    expr.gte(expr.add(expr.state("completedEras"), expr.lit(1)), maxErasLit),
  );
  return [
    reduce({ id: "pin-subject", when: "program.started" }, { subject: "subject" }),
    reduce(
      { id: "record-gate-clean", when: gate.cleanOutcome },
      {},
      {
        compute: {
          isTargetMet: expr.eq(expr.event("isTargetMet"), expr.lit(true)),
          isCleanExam: isCleanFinal,
          completedEras: expr.if(isCleanFinal, {
            whenTrue: expr.state("completedEras"),
            whenFalse: expr.add(expr.state("completedEras"), expr.lit(1)),
          }),
          era: expr.if(isCleanFinal, {
            whenTrue: expr.state("era"),
            whenFalse: expr.add(expr.state("era"), expr.lit(1)),
          }),
          afterCancelRoute: expr.if(isCleanFinal, {
            whenTrue: expr.lit("exam"),
            whenFalse: expr.lit("gate"),
          }),
        },
      },
    ),
    reduce(
      { id: "record-gate-stalled", when: gate.stalledOutcome },
      {},
      {
        compute: {
          isCleanExam: expr.lit(false),
          lastGap: eventStringOrEmpty("gap", "stalledCategory"),
          triesPath: eventStringOrEmpty("triesPath"),
          logsPath: eventStringOrEmpty("logsPath"),
          dataPath: eventStringOrEmpty("dataPath"),
          mlflowUri: eventStringOrEmpty("mlflowUri"),
          historyPath: eventStringOrEmpty("historyPath"),
          contextSummary: eventStringOrEmpty("contextSummary", "summary"),
        },
      },
    ),
    reduce(
      { id: "record-topology-proposal", when: architect.proposedOutcome },
      {},
      {
        compute: {
          childProposal: eventStringOrEmpty("childProposal", "childPlanJson"),
          childBatch: eventStringOrEmpty("childBatch", "batch"),
          loopProposal: eventStringOrEmpty("loopProposal", "loopPlanJson"),
          loopBatch: eventStringOrEmpty("loopBatch"),
          pendingLoopId: eventStringOrEmpty("loopId"),
          candidateLabel: eventStringOrEmpty("candidateLabel"),
        },
      },
    ),
  ];
}

function buildRefusalReducer(id: string, when: string): Reducer {
  const inc = (key: string): Expr => expr.add(expr.state(key), expr.lit(1));
  return reduce(
    { id, when },
    { lastRefusal: "reason" },
    { compute: { refusalCount: inc("refusalCount"), completedEras: inc("completedEras"), era: inc("era") } },
  );
}

function nextPlaybookExpr(): Expr {
  const label = expr.if(expr.gt(expr.len(expr.state("candidateLabel")), expr.lit(0)), {
    whenTrue: expr.state("candidateLabel"),
    whenFalse: expr.state("lastChild"),
  });
  const canAdd = expr.and(
    expr.eq(expr.event("isPromoted"), expr.lit(true)),
    expr.gt(expr.len(label), expr.lit(0)),
    expr.not(expr.includes(expr.state("graduatedPlaybook"), label)),
  );
  return expr.if(canAdd, {
    whenTrue: expr.append(expr.state("graduatedPlaybook"), label),
    whenFalse: expr.state("graduatedPlaybook"),
  });
}

function buildOrganismReducers(spec: OrganismWiringSpec, initial: Fields): readonly Reducer[] {
  const { examiner } = spec;
  const nextGraduatedList = nextPlaybookExpr();
  const reducers: Reducer[] = [
    ...buildGateAndArchitectReducers(spec),
    reduce({ id: "record-loop-spawned", when: "loopSpawned" }, { activeLoopId: "childRunId" }),
    reduce(
      { id: "record-loop-cancelled", when: "loopCancelled" },
      {},
      { compute: { activeLoopId: expr.lit("") } },
    ),
    reduce(
      { id: "record-loop-settled", when: spec.wakeEvent },
      {},
      {
        compute: {
          activeLoopId: expr.if(expr.eq(expr.state("activeLoopId"), expr.event("childRunId")), {
            whenTrue: expr.lit(""),
            whenFalse: expr.state("activeLoopId"),
          }),
        },
      },
    ),
    buildBranchDoneReducer(spec.branchOutcomeShape, initial),
    buildRefusalReducer("record-branch-refused", "branchRefused"),
    reduce(
      { id: "record-certified", when: examiner.certifiedOutcome },
      { isPromoted: "isPromoted" },
      {
        compute: {
          completedEras: expr.add(expr.state("completedEras"), expr.lit(1)),
          era: expr.add(expr.state("era"), expr.lit(1)),
          promotedCount: expr.if(expr.eq(expr.event("isPromoted"), expr.lit(true)), {
            whenTrue: expr.add(expr.state("promotedCount"), expr.lit(1)),
            whenFalse: expr.state("promotedCount"),
          }),
          graduatedPlaybook: nextGraduatedList,
          playbookJson: expr.json(nextGraduatedList),
          candidateLabel: expr.lit(""),
          lastChild: expr.lit(""),
        },
      },
    ),
  ];
  if (spec.hasSyncSubprogramRun) {
    reducers.push(
      reduce({ id: "record-subprogram-done", when: "subprogramCompleted" }, { lastChild: "childRunId" }),
      buildRefusalReducer("record-subprogram-failed", "subprogramFailed"),
    );
  }
  return reducers;
}

function buildUnhandledOutcomeRules(
  roles: readonly ResolvedRoleAction[],
  explicitRules: readonly Controller[],
): readonly Controller[] {
  const handledEvents = new Set(explicitRules.map((rule) => rule.when));
  return roles.flatMap((role) =>
    Object.keys(role.outcomes)
      .filter((event) => !handledEvents.has(event))
      .map((event): Controller => {
        handledEvents.add(event);
        return {
          id: `fail.${event}`,
          when: event,
          stops: ["failure"],
          intent: { kind: "stop", disposition: "failure" },
        };
      }),
  );
}

export type { OrganismWiringSpec };
export { buildOrganismInitialState, buildOrganismReducers, buildUnhandledOutcomeRules, LOOP_SETTLED_SHAPE };
