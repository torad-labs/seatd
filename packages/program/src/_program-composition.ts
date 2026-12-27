import { cap, scope } from "./capabilities.types.ts";
import { cluster } from "./cluster.ts";
import { expr } from "./expr.policy.ts";
import type { SchemaRegistry } from "./field-schema.policy.ts";
import {
  type CheckObjective,
  type Endpoint,
  on,
  program,
  reduce,
  type Source,
  spec,
} from "./program.types.ts";

const TIMEOUT_MS = 5000;
const BUDGET_ACTIONS = 16;

function makeEndpoint(id: string, actions: readonly string[]): Endpoint {
  return {
    template: { id, cwd: "/work", workspace: "isolated", argv: [id], adapter: id },
    catalog: { adapter: id, revision: "r1" },
    actions,
    cleanupMs: 100,
  };
}

function buildUnifiedSchemas(): SchemaRegistry {
  return {
    arm: {
      kind: "object",
      properties: { student: "number", reference: "number" },
      required: ["student", "reference"],
    },
    verdict: {
      kind: "union",
      variants: [
        { kind: "literal", value: "clean" },
        { kind: "literal", value: "wrong" },
      ],
    },
  };
}

function buildUnifiedCluster(): ReturnType<typeof cluster> {
  return cluster("gym-cluster", {
    caps: [
      cap.endpoint("world", {
        kind: "pipe-tool",
        mode: "exclusive",
        endpoint: makeEndpoint("world", ["reset", "step"]),
      }),
      cap.service("trainer", {
        mode: "shared-service",
        revision: "t1",
        capacity: 2,
        queue: 4,
        actions: ["learn", "seed"],
        dependsOn: ["world"],
      }),
      cap.stream("events", { source: "process-events", events: ["step.done"], dependsOn: ["world"] }),
    ],
    wires: [{ from: "world", to: "trainer", port: "episode.closed" }],
    budget: { maxActions: BUDGET_ACTIONS, timeoutMs: TIMEOUT_MS },
  });
}

function buildUnifiedSource(built: ReturnType<typeof cluster>, schemas: SchemaRegistry): Source {
  const examinerMonitor = spec("examiner", {
    observes: ["program.started", "verified", "seeded", "aborted"],
    state: { isChecked: false },
    initial: "idle",
    successStates: ["passed"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "checking" } },
      checking: {
        kind: "hot",
        on: {
          seeded: "failed",
          aborted: "failed",
          verified: [
            {
              to: "passed",
              guard: expr.eq(expr.event("verdict"), expr.lit("clean")),
              patch: { isChecked: expr.lit(true) },
            },
            { to: "failed" },
          ],
        },
      },
      passed: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
  return program({
    name: "unified-v2",
    caps: built.caps,
    clusters: [built.spec],
    specs: [examinerMonitor],
    scopes: [scope.keyed("revisions", { keyField: "head", policy: "replace-by-key", events: ["verified"] })],
    schemas,
    initial: { subject: "", notes: null, history: [] },
    reducers: [reduce({ id: "remember", when: "program.started" }, { subject: "subject" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("reset", { subject: "subject" })),
      on({ id: "decide", when: "ready" }, ({ chooseMenu, request, emit }) =>
        chooseMenu("strategy", {
          context: ["subject"],
          options: {
            step: request("step", { subject: "subject" }),
            seed: request("seed", { subject: "subject" }),
            abort: emit("aborted"),
          },
          defaultOption: "step",
        }),
      ),
      on({ id: "finish", when: "verified" }, ({ match, stop }) =>
        match([
          { guard: expr.eq(expr.event("verdict"), expr.lit("clean")), intent: stop("success") },
          { intent: stop("failure") },
        ]),
      ),
      on({ id: "afterSeed", when: "seeded" }, ({ stop }) => stop("failure")),
      on({ id: "afterAbort", when: "aborted" }, ({ stop }) => stop("failure")),
    ],
  });
}

function buildUnifiedFixture(): {
  readonly source: Source;
  readonly objective: CheckObjective;
  readonly schemas: SchemaRegistry;
  readonly drainOrder: readonly string[];
} {
  const built = buildUnifiedCluster();
  const schemas = buildUnifiedSchemas();
  const source = buildUnifiedSource(built, schemas);
  const objective: CheckObjective = {
    action: "reset",
    timeoutMs: TIMEOUT_MS,
    caps: built.caps,
    clusters: [built.spec],
    contract: spec({
      scope: "unified",
      limit: 4,
      proof: "verified",
      emits: { aborted: {} },
      schemas,
      effects: {
        reset: { input: { subject: "string" }, outcomes: { ready: {} } },
        step: {
          input: { subject: "string" },
          outcomes: {
            verified: {
              verdict: { kind: "ref", name: "verdict" },
              arms: { kind: "array", element: { kind: "ref", name: "arm" }, maxLength: 8 },
              note: { kind: "nullable", of: "string" },
            },
          },
        },
        seed: { input: { subject: "string" }, outcomes: { seeded: {} } },
        learn: { input: { subject: "string" }, outcomes: { seeded: {} } },
      },
    }),
    policy: {
      rule: "decide",
      role: "student",
      checkpoint: "ckpt-1",
      visible: ["subject"],
      limit: 2,
      mode: "model",
    },
    routes: [{ action: "seed", intercept: "learn" }],
  };
  return { source, objective, schemas, drainOrder: built.spec.drainOrder };
}

export { buildUnifiedFixture };
