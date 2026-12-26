import { expr } from "@seatd/workflow/expr";
import {
  type CheckObjective,
  type Controller,
  type Effect,
  on,
  program,
  type ReactionPlan,
  type Reducer,
  reduce,
  type Source,
  spec,
} from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import type { EnvironmentDescriptor, ViewSpec } from "../../../packages/gym/src/gym.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import {
  buildGymK3Environment,
  buildGymK3View,
  CAMPAIGN_LIMIT,
  examPassGuard,
  type GymK3Paths,
  TIMEOUT_MS,
  TRANSFER_SCHEMAS,
} from "./_multi-role-gym-k3-env.ts";

const WARMUP_COUNT = 3;
const MAX_ROUNDS = 3;

const SCHOOL_EFFECTS: Readonly<Record<string, Effect>> = {
  "practice.warmup": {
    cap: "practice",
    input: { slot: "number" },
    outcomes: { "episode.finished": { verdict: "string", slot: "number" } },
  },
  "trainer.seed": {
    cap: "trainer",
    input: { clean: "number", completed: "number" },
    outcomes: { "student.ready": { revision: "string", ticketId: "string" } },
  },
  "student.prompt": {
    cap: "student",
    input: { brief: "string" },
    outcomes: { "curriculum.proposed": { summary: "string", turnId: "string" } },
  },
  "builder.build": {
    cap: "builder",
    input: {},
    outcomes: {
      "gym.built": { ref: "string", allDenied: "boolean", artifactId: "string", digest: "string" },
    },
  },
  "practice.run": {
    cap: "practice",
    input: { recipe: "string" },
    outcomes: { "practice.completed": { ref: "string", wave: "string" } },
  },
  "trainer.learn": {
    cap: "trainer",
    input: { evidence: "string" },
    outcomes: { "checkpoint.published": { revision: "string", ticketId: "string" } },
  },
  "examiner.score": {
    cap: "examiner",
    input: { checkpoint: "string" },
    outcomes: {
      "exam.reported": {
        checkpoint: "string",
        clean: "number",
        damaged: "number",
        transfer: { kind: "array", element: { kind: "ref", name: "transferArm" }, maxLength: 8 },
      },
    },
  },
};

function schoolReducers(): readonly Reducer[] {
  return [
    reduce(
      { id: "count-label", when: "episode.labelled" },
      {},
      {
        compute: {
          completed: expr.add(expr.state("completed"), expr.lit(1)),
          clean: expr.add(expr.state("clean"), expr.event("label")),
          labels: expr.append(expr.state("labels"), expr.event("label")),
        },
      },
    ),
    reduce({ id: "seed-ready", when: "student.ready" }, { checkpoint: "revision" }),
    reduce({ id: "record-built", when: "gym.built" }, { recipeRef: "ref", allDenied: "allDenied" }),
    reduce({ id: "record-practice", when: "practice.completed" }, { practiceRef: "ref", checkpoint: "wave" }),
    reduce(
      { id: "decrement-rounds", when: "exam.continue" },
      {},
      { compute: { remaining: expr.sub(expr.state("remaining"), expr.lit(1)) } },
    ),
  ];
}

function schoolRules(): readonly Controller[] {
  return [
    on({ id: "open-warmup", when: "program.started" }, ({ request }) =>
      request("practice.warmup", { slot: "completed" }),
    ),
    on({ id: "label-episode", when: "episode.finished" }, ({ emit }) =>
      emit("episode.labelled", {
        payload: {
          label: expr.if(expr.eq(expr.event("verdict"), expr.lit("clean")), {
            whenTrue: expr.lit(1),
            whenFalse: expr.lit(0),
          }),
        },
      }),
    ),
    on({ id: "advance-warmup", when: "episode.labelled" }, ({ match, request }) =>
      match([
        {
          guard: expr.lt(expr.state("completed"), expr.lit(WARMUP_COUNT)),
          intent: request("practice.warmup", { slot: "completed" }),
        },
        { intent: request("trainer.seed", { clean: "clean", completed: "completed" }) },
      ]),
    ),
    on({ id: "choose-curriculum", when: "student.ready" }, ({ chooseMenu, request, stop }) =>
      chooseMenu("curriculum", {
        context: ["checkpoint", "remaining"],
        options: { propose: request("student.prompt", { brief: "checkpoint" }), halt: stop("failure") },
        defaultOption: "propose",
      }),
    ),
    on({ id: "build-confined", when: "curriculum.proposed" }, ({ request }) => request("builder.build", {})),
    on({ id: "run-practice", when: "gym.built" }, ({ request }) =>
      request("practice.run", { recipe: "recipeRef" }),
    ),
    on({ id: "train-candidate", when: "practice.completed" }, ({ request }) =>
      request("trainer.learn", { evidence: "practiceRef" }),
    ),
    on({ id: "score-candidate", when: "checkpoint.published" }, ({ request }) =>
      request("examiner.score", { checkpoint: "checkpoint" }),
    ),
    on({ id: "judge-exam", when: "exam.reported" }, ({ match, emit }) =>
      match([
        { guard: examPassGuard(), intent: emit("exam.passed", { reads: { checkpoint: "checkpoint" } }) },
        { intent: emit("exam.continue", { reads: { checkpoint: "checkpoint" } }) },
      ]),
    ),
    on({ id: "continue-or-exhaust", when: "exam.continue" }, ({ match, request, stop }) =>
      match([
        {
          guard: expr.gt(expr.state("remaining"), expr.lit(0)),
          intent: request("practice.run", { recipe: "recipeRef" }),
        },
        { intent: stop("exhausted") },
      ]),
    ),
    on({ id: "graduate", when: "exam.passed" }, ({ stop }) => stop("success")),
  ];
}

function schoolObjective(env: EnvironmentDescriptor): CheckObjective {
  return {
    action: "practice.warmup",
    timeoutMs: TIMEOUT_MS,
    caps: env.caps,
    clusters: [env.cluster],
    specs: env.specs,
    ...(env.participant.policy !== undefined && { policy: env.participant.policy }),
    contract: spec({
      scope: "browser-school-k3",
      limit: CAMPAIGN_LIMIT,
      proof: "exam.passed",
      schemas: TRANSFER_SCHEMAS,
      emits: {
        "episode.labelled": { label: "number" },
        "exam.continue": { checkpoint: "string" },
        "exam.passed": { checkpoint: "string" },
      },
      effects: SCHOOL_EFFECTS,
    }),
  };
}

function buildGymK3Campaign(paths: GymK3Paths): {
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
  readonly viewSpec: ViewSpec;
  readonly tapProfile: TapProfile;
} {
  const env = buildGymK3Environment(paths);
  const source: Source = program({
    name: "browser-school-k3",
    caps: env.caps,
    clusters: [env.cluster],
    specs: env.specs,
    schemas: TRANSFER_SCHEMAS,
    initial: {
      completed: 0,
      clean: 0,
      labels: [],
      checkpoint: "w0",
      recipeRef: "",
      allDenied: false,
      practiceRef: "",
      remaining: MAX_ROUNDS,
    },
    reducers: schoolReducers(),
    rules: schoolRules(),
  });
  const objective = schoolObjective(env);
  const { viewSpec, tapProfile } = buildGymK3View();
  return { plan: compileProgram(source, objective), objective, viewSpec, tapProfile };
}

export { buildGymK3Campaign };
