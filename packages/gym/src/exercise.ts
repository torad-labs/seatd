import {
  type CheckObjective,
  type CleanupIntent,
  type Duty,
  type Effect,
  type Expr,
  type KeyedScopeSpec,
  type MonitorTransition,
  on,
  type Policy,
  program,
  reduce,
  type SchemaRegistry,
  type ScopeSpec,
  type Shape,
  type Source,
  type SpecMonitor,
  spec,
} from "@seatd/workflow/program";
import type { ExercisePlan, TransferExerciseConfig } from "./gym.types.ts";
import { activeRoutesFor, failOn, remember } from "./lesson.ts";
import { isPositive, isPresent } from "./roles.ts";

const TRANSFER_SCHEMAS: SchemaRegistry = {
  transferArm: {
    kind: "object",
    properties: { student: "number", reference: "number" },
    required: ["student", "reference"],
  },
};

const EXAM_REPORT_SHAPE: Shape = {
  checkpoint: "string",
  clean: "number",
  damaged: "number",
  transfer: { kind: "array", element: { kind: "ref", name: "transferArm" }, maxLength: 16 },
};

function graduateExpr(minBrowseClean: number, minTransferGain: number): Expr {
  return {
    op: "and",
    args: [
      { op: "gte", left: { op: "event", path: ["clean"] }, right: { op: "lit", value: minBrowseClean } },
      { op: "eq", left: { op: "event", path: ["damaged"] }, right: { op: "lit", value: 0 } },
      {
        op: "gt",
        left: { op: "len", target: { op: "event", path: ["transfer"] } },
        right: { op: "lit", value: 0 },
      },
      {
        op: "every",
        list: { op: "event", path: ["transfer"] },
        binding: "arm",
        predicate: {
          op: "gte",
          left: {
            op: "sub",
            left: { op: "get", target: { op: "var", name: "arm" }, key: "student" },
            right: { op: "get", target: { op: "var", name: "arm" }, key: "reference" },
          },
          right: { op: "lit", value: minTransferGain },
        },
      },
    ],
  };
}

function buildTransferMonitor(
  examinerId: string,
  minBrowseClean: number,
  minTransferGain: number,
): SpecMonitor {
  const canGraduate = graduateExpr(minBrowseClean, minTransferGain);
  const bumpRound: Expr = {
    op: "add",
    left: { op: "state", path: ["rounds"] },
    right: { op: "lit", value: 1 },
  };
  const examTransitions: readonly MonitorTransition[] = [
    {
      to: "passed",
      guard: canGraduate,
      patch: { rounds: bumpRound, isCertified: { op: "lit", value: true } },
    },
    { to: "continuing", patch: { rounds: bumpRound } },
  ];
  return spec(examinerId, {
    observes: ["program.started", "exam.reported", "rounds.exhausted"],
    state: { rounds: 0, isCertified: false },
    initial: "idle",
    successStates: ["passed"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "checking" } },
      checking: {
        kind: "hot",
        escape: "rounds.exhausted",
        on: { "exam.reported": examTransitions, "rounds.exhausted": "exhausted" },
      },
      continuing: {
        kind: "cold",
        on: { "exam.reported": examTransitions, "rounds.exhausted": "exhausted" },
      },
      passed: { kind: "cold" },
      exhausted: { kind: "cold" },
    },
  });
}

function buildExerciseSource(
  name: string,
  config: TransferExerciseConfig,
  options: {
    readonly monitor: SpecMonitor;
    readonly scopes: readonly ScopeSpec[];
    readonly resetAction: string;
    readonly cleanup?: CleanupIntent;
  },
): Source {
  const canGraduate = graduateExpr(config.minBrowseClean, config.minTransferGain);
  const decrement: Expr = {
    op: "sub",
    left: { op: "state", path: ["remaining"] },
    right: { op: "lit", value: 1 },
  };
  return program({
    name,
    caps: config.environment.caps,
    clusters: [config.environment.cluster],
    specs: [options.monitor],
    scopes: options.scopes,
    schemas: TRANSFER_SCHEMAS,
    initial: { subject: "", checkpoint: "", remaining: config.maxRounds },
    reducers: [
      remember,
      reduce(
        { id: "trackExam", when: "exam.reported" },
        { checkpoint: "checkpoint" },
        { compute: { remaining: decrement } },
      ),
    ],
    rules: [
      on({ id: "openWorld", when: "program.started" }, ({ request }) => {
        if (options.cleanup !== undefined) {
          return request(options.resetAction, { subject: "subject" }, { onExit: [options.cleanup] });
        }
        return request(options.resetAction, { subject: "subject" });
      }),
      on({ id: "chooseStrategy", when: "ready" }, ({ chooseMenu, request, stop }) =>
        chooseMenu("curriculum", {
          context: ["subject", "remaining"],
          options: {
            practice: request("step", { subject: "subject" }),
            examine: request("examine", { subject: "subject" }),
            abort: stop("failure"),
          },
          defaultOption: "practice",
        }),
      ),
      on({ id: "afterPractice", when: "practiced" }, ({ request }) =>
        request("examine", { subject: "subject" }),
      ),
      on({ id: "judgeExam", when: "exam.reported" }, ({ match, request, stop }) =>
        match([
          { guard: canGraduate, intent: stop("graduated") },
          {
            guard: { op: "gt", left: { op: "state", path: ["remaining"] }, right: { op: "lit", value: 0 } },
            intent: request("step", { subject: "subject" }),
          },
          { intent: stop("exhausted") },
        ]),
      ),
      failOn("unclean"),
      failOn("interrupted"),
      failOn("exam.interrupted"),
    ],
  });
}

function buildExerciseObjective(
  name: string,
  config: TransferExerciseConfig,
  options: {
    readonly monitor: SpecMonitor;
    readonly scopes: readonly ScopeSpec[];
    readonly resetAction: string;
    readonly duties?: readonly Duty[];
  },
): {
  readonly objective: CheckObjective;
  readonly limit: number;
} {
  const { environment: env, trials: trialPlan } = config;
  const effects: Record<string, Effect> = {
    [options.resetAction]: {
      cap: env.world.id,
      input: { subject: "string" },
      outcomes: { ready: {}, unclean: {} },
    },
    step: { cap: env.world.id, input: { subject: "string" }, outcomes: { practiced: {}, interrupted: {} } },
    examine: {
      input: { subject: "string" },
      outcomes: { "exam.reported": EXAM_REPORT_SHAPE, "exam.interrupted": {} },
    },
  };
  const activeRoutes = activeRoutesFor(effects, env.routes);
  const limit = config.maxRounds * 2 + 2;
  const contract = spec({ scope: name, limit, proof: "exam.reported", schemas: TRANSFER_SCHEMAS, effects });
  const policy: Policy = env.participant.policy ?? {
    rule: "chooseStrategy",
    role: env.participant.id,
    checkpoint: "seed",
    visible: ["subject", "remaining"],
    limit: config.maxRounds,
    mode: "model",
  };
  return {
    limit,
    objective: {
      action: options.resetAction,
      timeoutMs: trialPlan.timeoutMs,
      caps: env.caps,
      clusters: [env.cluster],
      specs: [options.monitor],
      scopes: options.scopes,
      ...(options.duties !== undefined && { duties: options.duties }),
      ...(activeRoutes.length > 0 && { routes: activeRoutes }),
      policy,
      contract,
    },
  };
}

/** Compose a multi-role curriculum & transfer-gain exercise with a sealed examiner monitor. */
function exercise(name: string, config: TransferExerciseConfig): ExercisePlan {
  if (
    !(
      isPresent(name) &&
      isPositive(config.minBrowseClean) &&
      isPositive(config.minTransferGain) &&
      isPositive(config.maxRounds)
    )
  ) {
    throw new Error("Exercise requires non-empty name and positive browse, transfer and round bounds");
  }
  const { environment: env, trials: trialPlan } = config;
  const monitor = buildTransferMonitor(env.examiner.id, config.minBrowseClean, config.minTransferGain);
  const resetAction = env.world.resetAction ?? "reset";
  let cleanup: CleanupIntent | undefined;
  let duties: readonly Duty[] | undefined;
  if (env.world.cleanupAction !== undefined) {
    cleanup = { action: env.world.cleanupAction, cap: env.world.id, reads: { subject: "subject" } };
    duties = [{ id: "cleanup.world", action: env.world.cleanupAction, after: [] }];
  }
  const keyedScope: KeyedScopeSpec = {
    kind: "keyed",
    id: `${name}.checkpoints`,
    keyField: "checkpoint",
    policy: "replace-by-key",
    events: ["exam.reported"],
  };
  const fanoutScope: ScopeSpec = {
    ...trialPlan.scope,
    itemEvent: "practiced",
    closeEvent: "exam.reported",
  };
  const scopes: readonly ScopeSpec[] = [fanoutScope, keyedScope];
  const { objective, limit } = buildExerciseObjective(name, config, {
    monitor,
    scopes,
    resetAction,
    ...(duties !== undefined && { duties }),
  });
  const source = buildExerciseSource(name, config, {
    monitor,
    scopes,
    resetAction,
    ...(cleanup !== undefined && { cleanup }),
  });
  return {
    environment: env,
    monitor,
    scopes,
    source,
    objective,
    batch: {
      ...trialPlan.batch,
      maxActions: trialPlan.batch.slots.length * (limit + (duties?.length ?? 0)),
    },
    views: config.views ?? [],
  };
}

export { exercise };
