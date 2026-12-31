import type {
  Binding,
  Capability,
  CheckObjective,
  Controller,
  Fields,
  ProgramPlan,
  RealmPolicy,
  Reducer,
  Shape,
  Source,
  SpecMonitor,
} from "@seatd/program/program";
import type { TrainingReviewConfig, TrainingReviewUnit } from "./review.types.ts";

interface OrganismGateSpec {
  readonly capability: Binding;
  readonly action?: string;
  readonly cleanOutcome?: string;
  readonly stalledOutcome?: string;
  readonly reads?: Readonly<Record<string, string>>;
}

interface OrganismReviewSpec {
  readonly reviewer: TrainingReviewConfig | TrainingReviewUnit;
  /** Categorical verdicts (from `verdictOptions`) that skip architect expansion for the stalled era. */
  readonly skipExpansionVerdicts?: readonly string[];
  readonly shouldSkipOnNoChange?: boolean;
}

interface OrganismArchitectSpec {
  readonly capability: Binding;
  readonly action?: string;
  readonly proposedOutcome?: string;
  readonly reads?: Readonly<Record<string, string>>;
}

interface OrganismExaminerSpec {
  readonly capability: Binding;
  readonly action?: string;
  readonly certifiedOutcome?: string;
  readonly sealedActions?: readonly string[];
  readonly reads?: Readonly<Record<string, string>>;
}

interface OrganismChildEnvelope {
  /** Capabilities open-topology children and spawned background loops may use (never examiner/architect). */
  readonly caps: readonly (Capability | Binding)[];
  /** Optional narrowed action list; defaults to all non-sealed actions of `caps`. */
  readonly actions?: readonly string[];
  /** Optional initial action and proof event for the child envelope template; auto-derived from `caps[0]` when omitted. */
  readonly defaultAction?: string;
  readonly defaultProof?: string;
  readonly specs?: readonly SpecMonitor[];
  readonly realmPolicy?: RealmPolicy;
  readonly childLimit?: number;
}

interface OrganismBudgetConfig {
  readonly maxEras?: number;
  readonly timeoutMs?: number;
  readonly limit?: number;
  readonly childTimeoutMs?: number;
  readonly reserveMs?: number;
  readonly maxProposals?: number;
  readonly maxChildren?: number;
  readonly maxChildActions?: number;
  readonly maxDepth?: number;
}

interface OrganismConfig {
  readonly cwd: string;
  /** Held-out datasets / exam directories masked across review, architect confinement, and every child grant. */
  readonly sealedPaths?: readonly string[];
  readonly fastGate: Binding | OrganismGateSpec;
  readonly review?: TrainingReviewConfig | TrainingReviewUnit | OrganismReviewSpec;
  readonly architect: Binding | OrganismArchitectSpec;
  readonly examiner: Binding | OrganismExaminerSpec;
  readonly childEnvelope: OrganismChildEnvelope;
  /** Typed return fields expected on `branchDone` (merged with `{ child: "string" }`) and forwarded into state and `examiner.certify`. */
  readonly branchOutcomeShape?: Shape;
  readonly budget?: OrganismBudgetConfig;
  readonly branchPort?: string;
  readonly loopCapId?: string;
  readonly extraCaps?: readonly (Capability | Binding)[];
  readonly extraSpecs?: readonly SpecMonitor[];
  readonly extraInitial?: Fields;
  readonly extraReducers?: readonly Reducer[];
  readonly extraRules?: readonly Controller[];
}

interface OrganismPlan {
  readonly name: string;
  readonly source: Source;
  readonly objective: CheckObjective;
  readonly plan: ProgramPlan;
  readonly ports: {
    readonly branchPort: string;
    readonly loopCapId: string;
  };
}

export type {
  OrganismArchitectSpec,
  OrganismBudgetConfig,
  OrganismChildEnvelope,
  OrganismConfig,
  OrganismExaminerSpec,
  OrganismGateSpec,
  OrganismPlan,
  OrganismReviewSpec,
};
