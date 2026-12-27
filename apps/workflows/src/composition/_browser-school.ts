import { expr } from "@seatd/workflow/expr";
import {
  type CheckObjective,
  type Controller,
  type Expr,
  on,
  program,
  type ReactionPlan,
  type Reducer,
  reduce,
  type SpecMonitor,
  spec,
} from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import type { SchemaRegistry } from "@seatd/workflow/schema-v2";

const WARMUP_COUNT = 3;
const PASS_CLEAN = 90;
const MIN_GAIN = 10;
const SCHOOL_LIMIT = 20;
const SCHOOL_TIMEOUT_MS = 60_000;

function examPassGuard(): Expr {
  return expr.and(
    expr.gte(expr.event("clean"), expr.lit(PASS_CLEAN)),
    expr.eq(expr.event("damaged"), expr.lit(0)),
    expr.every(expr.event("transfer"), {
      binding: "arm",
      predicate: expr.gte(
        expr.sub(expr.get(expr.var("arm"), "student"), expr.get(expr.var("arm"), "reference")),
        expr.lit(MIN_GAIN),
      ),
    }),
  );
}

function buildExaminerMonitor(): SpecMonitor {
  return spec("examiner-gate", {
    observes: ["checkpoint.published", "exam.reported"],
    state: { candidate: "", lastClean: 0 },
    initial: "idle",
    successStates: ["passed"],
    isSealed: true,
    states: {
      idle: {
        kind: "cold",
        on: { "checkpoint.published": { to: "examining", patch: { candidate: expr.event("checkpoint") } } },
      },
      examining: {
        kind: "hot",
        on: {
          "exam.reported": [
            {
              to: "passed",
              guard: expr.and(expr.eq(expr.event("checkpoint"), expr.state("candidate")), examPassGuard()),
              patch: { lastClean: expr.event("clean") },
            },
            { to: "continue", patch: { lastClean: expr.event("clean") } },
          ],
        },
      },
      continue: {
        kind: "cold",
        on: { "checkpoint.published": { to: "examining", patch: { candidate: expr.event("checkpoint") } } },
      },
      passed: { kind: "cold" },
    },
  });
}

function schoolRules(): Controller[] {
  return [
    on({ id: "open-warmup", when: "program.started" }, ({ request }) =>
      request("browser.episode", { slot: "completed" }),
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
          intent: request("browser.episode", { slot: "completed" }),
        },
        { intent: request("trainer.seed", { clean: "clean", completed: "completed" }) },
      ]),
    ),
    on({ id: "choose-curriculum", when: "student.ready" }, ({ chooseMenu, request, stop }) =>
      chooseMenu("curriculum", {
        context: ["checkpoint", "remaining"],
        options: { practice: request("builder.attach", { checkpoint: "checkpoint" }), halt: stop("failure") },
        defaultOption: "practice",
      }),
    ),
    on({ id: "train-candidate", when: "practice.completed" }, ({ request }) =>
      request("trainer.learn", { checkpoint: "checkpoint", evidence: "practiceRef" }),
    ),
    on({ id: "request-exam", when: "checkpoint.published" }, ({ request }) =>
      request("exam.run", { checkpoint: "checkpoint" }),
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
          intent: request("builder.attach", { checkpoint: "checkpoint" }),
        },
        { intent: stop("exhausted") },
      ]),
    ),
    on({ id: "graduate", when: "exam.passed" }, ({ stop }) => stop("success")),
  ];
}

function schoolReducers(): Reducer[] {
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
    reduce({ id: "seed-checkpoint", when: "student.ready" }, { checkpoint: "checkpoint" }),
    reduce({ id: "record-practice", when: "practice.completed" }, { practiceRef: "ref" }),
    reduce({ id: "record-candidate", when: "checkpoint.published" }, { checkpoint: "checkpoint" }),
    reduce(
      { id: "decrement-rounds", when: "exam.continue" },
      {},
      { compute: { remaining: expr.sub(expr.state("remaining"), expr.lit(1)) } },
    ),
  ];
}

function schoolObjective(schemas: SchemaRegistry): CheckObjective {
  return {
    action: "browser.episode",
    timeoutMs: SCHOOL_TIMEOUT_MS,
    contract: spec({
      scope: "school",
      limit: SCHOOL_LIMIT,
      proof: "exam.passed",
      schemas,
      emits: {
        "episode.labelled": { label: "number" },
        "exam.continue": { checkpoint: "string" },
        "exam.passed": { checkpoint: "string" },
      },
      effects: {
        "browser.episode": {
          input: { slot: "number" },
          outcomes: { "episode.finished": { verdict: "string" } },
        },
        "trainer.seed": {
          input: { clean: "number", completed: "number" },
          outcomes: { "student.ready": { checkpoint: "string" } },
        },
        "builder.attach": {
          input: { checkpoint: "string" },
          outcomes: { "practice.completed": { ref: "string" } },
        },
        "trainer.learn": {
          input: { checkpoint: "string", evidence: "string" },
          outcomes: { "checkpoint.published": { checkpoint: "string" } },
        },
        "exam.run": {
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
      },
    }),
    policy: {
      rule: "choose-curriculum",
      role: "student",
      checkpoint: "w1",
      visible: ["checkpoint", "remaining"],
      limit: 1,
      mode: "model",
    },
  };
}

function buildBrowserSchool(options?: { readonly isReversed?: boolean }): {
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
} {
  const schemas: SchemaRegistry = {
    transferArm: {
      kind: "object",
      properties: { student: "number", reference: "number" },
      required: ["student", "reference"],
    },
  };
  let rules = schoolRules();
  let reducers = schoolReducers();
  if (options?.isReversed === true) {
    rules = rules.toReversed();
    reducers = reducers.toReversed();
  }
  const source = program({
    name: "browser-school",
    specs: [buildExaminerMonitor()],
    schemas,
    initial: { completed: 0, clean: 0, labels: [], checkpoint: "w0", practiceRef: "", remaining: 3 },
    rules,
    reducers,
  });
  const objective = schoolObjective(schemas);
  return { plan: compileProgram(source, objective), objective };
}

export { buildBrowserSchool };
