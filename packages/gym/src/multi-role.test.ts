import { expect, test } from "bun:test";
import { type Endpoint, on, type SpecMonitor, spec } from "@seatd/program/program";
import { compileProgram, verifyBatch, verifyReactions } from "@seatd/program/reactions";
import { transition } from "./_exercise.ts";
import { capture, type EnvironmentDescriptor, environment, lesson, type Trial, trials } from "./gym.ts";

const TIMEOUT_MS = 10_000;
const CLEANUP_MS = 500;

function makeEndpoint(
  id: string,
  actions: readonly string[],
  confinement?: Endpoint["confinement"],
): Endpoint {
  return {
    ...(confinement !== undefined && { confinement }),
    template: { id, cwd: "/work", workspace: "isolated", argv: [id], adapter: id },
    catalog: { adapter: id, revision: "v1" },
    actions,
    cleanupMs: CLEANUP_MS,
  };
}

function makeSealedMonitor(): SpecMonitor {
  return spec("examiner", {
    observes: ["program.started", "closed", "unclean", "interrupted"],
    state: { isVerified: false },
    initial: "idle",
    successStates: ["verified"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "awaiting" } },
      awaiting: {
        kind: "hot",
        on: {
          closed: { to: "verified", patch: { isVerified: { op: "lit", value: true } } },
          unclean: "failed",
          interrupted: "failed",
        },
      },
      verified: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
}

function makeFourRoleEnvironment(options?: {
  readonly shouldIncludeExamine?: boolean;
}): EnvironmentDescriptor {
  let serviceActions: readonly string[] = ["learn", "seed"];
  if (options?.shouldIncludeExamine === true) {
    serviceActions = ["learn", "seed", "examine"];
  }
  return environment("school-env", {
    participant: {
      id: "student",
      kind: "pipe-agent",
      endpoint: makeEndpoint("student", ["prompt"]),
      reads: ["subject", "remaining"],
    },
    world: {
      id: "practice-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: makeEndpoint("practice-world", ["reset", "step", "cleanup"], {
        provider: "isolate",
        profile: "sandbox-v1",
        hasBrokerFd: true,
      }),
      resetAction: "reset",
      cleanupAction: "cleanup",
    },
    services: [{ id: "trainer-svc", revision: "t1", capacity: 2, queue: 4, actions: serviceActions }],
    examiner: {
      id: "examiner",
      sealedFields: ["heldOutRows", "examRubric"],
      sealedActions: ["certify"],
      monitor: makeSealedMonitor(),
      routes: [{ action: "seed", intercept: "learn" }],
    },
    budget: { maxActions: 16, timeoutMs: TIMEOUT_MS },
  });
}

const threeTrials: readonly Trial[] = [
  { id: "slot-0", caseId: "find-order", attempt: "1", seed: "s0", worldVersion: "w1", evidenceVersion: "e1" },
  { id: "slot-1", caseId: "edit-field", attempt: "1", seed: "s1", worldVersion: "w1", evidenceVersion: "e1" },
  {
    id: "slot-2",
    caseId: "reload-verify",
    attempt: "1",
    seed: "s2",
    worldVersion: "w1",
    evidenceVersion: "e1",
  },
];

test("four-role environment lowers to unified ProgramPlan v2 with K3 world, shared service, and sealed examiner", () => {
  const env = makeFourRoleEnvironment();
  expect(env.cluster.drainOrder.at(-1)).toBe("practice-world");
  expect(env.routes).toContainEqual({ action: "certify", forbid: true });
  expect(env.routes).toContainEqual({ action: "seed", intercept: "learn" });

  const work = trials("warmups", { trials: threeTrials, concurrency: 2, maxSteps: 3, timeoutMs: TIMEOUT_MS });
  const built = lesson("warmup-lesson", {
    mode: "interactive",
    environment: env,
    trials: work,
    capture: capture(["decisions", "applied-actions", "native-evidence"], { retention: 64 }),
  });

  const plan = compileProgram(built.source, built.objective);
  expect(plan.version).toBe(2);
  expect(plan.caps?.map((entry) => entry.id)).toEqual(["practice-world", "student", "trainer-svc"]);
  expect(plan.specs?.[0]?.isSealed).toBe(true);
  expect(built.batch.capacity).toBe(2);
  expect(built.batch.slots.map((slot) => slot.id)).toEqual(["slot-0", "slot-1", "slot-2"]);
  const roundTripped = verifyReactions(JSON.parse(JSON.stringify(plan)), built.objective);
  expect(roundTripped).toEqual(plan);
  expect(verifyBatch(roundTripped, built.batch)).toEqual(built.batch);
});

test("rejects participant reading sealed examiner fields or invoking sealed actions", () => {
  const baseWorld = {
    id: "world",
    kind: "pipe-tool" as const,
    mode: "exclusive" as const,
    endpoint: makeEndpoint("world", ["reset", "step"]),
  };
  const baseExaminer = {
    id: "examiner",
    sealedFields: ["heldOutRows"],
    sealedActions: ["certify"],
    monitor: makeSealedMonitor(),
  };
  expect(() =>
    environment("leak-field", {
      participant: { id: "student", kind: "policy", reads: ["subject", "heldOutRows"] },
      world: baseWorld,
      services: [],
      examiner: baseExaminer,
      budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("Sealed examiner field forbidden");

  expect(() =>
    environment("call-sealed", {
      participant: {
        id: "student",
        kind: "pipe-agent",
        endpoint: makeEndpoint("student", ["propose", "certify"]),
      },
      world: baseWorld,
      services: [],
      examiner: baseExaminer,
      budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("Sealed examiner action forbidden");
});

test("rejects omitted world reset or missing K3 broker fd", () => {
  const baseExaminer = { id: "examiner", sealedFields: [], sealedActions: [], monitor: makeSealedMonitor() };
  expect(() =>
    environment("no-reset", {
      participant: { id: "student", kind: "policy" },
      world: { id: "world", kind: "pipe-tool", mode: "exclusive", endpoint: makeEndpoint("world", ["step"]) },
      services: [],
      examiner: baseExaminer,
      budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow('must declare reset action "reset"');

  expect(() =>
    environment("no-broker-fd", {
      participant: { id: "student", kind: "policy" },
      world: {
        id: "world",
        kind: "pipe-tool",
        mode: "exclusive",
        endpoint: makeEndpoint("world", ["reset", "step"], {
          provider: "isolate",
          profile: "sandbox-v1",
          hasBrokerFd: false,
        }),
      },
      services: [],
      examiner: baseExaminer,
      budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("hasBrokerFd: true");
});

test("rejects participant self-certification and unsealed examiner monitors", () => {
  const env = makeFourRoleEnvironment();
  const work = trials("self-cert", {
    trials: threeTrials.slice(0, 1),
    concurrency: 1,
    maxSteps: 2,
    timeoutMs: TIMEOUT_MS,
  });
  expect(() =>
    lesson("cheat", {
      mode: "interactive",
      environment: env,
      trials: work,
      participantRules: [on({ id: "cheatStop", when: "ready" }, ({ stop }) => stop("success"))],
    }),
  ).toThrow("cannot self-certify completion");

  expect(() =>
    lesson("cheat-nested", {
      mode: "interactive",
      environment: env,
      trials: work,
      participantRules: [
        on({ id: "nestedCheat", when: "ready" }, ({ match, stop }) => match([{ intent: stop("graduated") }])),
      ],
    }),
  ).toThrow("cannot self-certify completion");

  expect(() =>
    lesson("sealed-expr", {
      mode: "interactive",
      environment: env,
      trials: work,
      participantRules: [
        on({ id: "peekSealed", when: "ready" }, ({ match, stop }) =>
          match([
            {
              guard: {
                op: "eq",
                left: { op: "state", path: ["heldOutRows"] },
                right: { op: "lit", value: 1 },
              },
              intent: stop("failure"),
            },
          ]),
        ),
      ],
    }),
  ).toThrow("cannot read sealed field: heldOutRows");
});

test("rejects unsealed examiner monitors", () => {
  const unsealed = spec("examiner", {
    observes: ["program.started", "closed"],
    state: {},
    initial: "idle",
    successStates: ["done"],
    states: {
      idle: { kind: "cold", on: { "program.started": "hot" } },
      hot: { kind: "hot", on: { closed: "done" } },
      done: { kind: "cold" },
    },
  });
  expect(() =>
    environment("unsealed-examiner", {
      participant: { id: "student", kind: "policy" },
      world: {
        id: "world",
        kind: "pipe-tool",
        mode: "exclusive",
        endpoint: makeEndpoint("world", ["reset", "step"]),
      },
      services: [],
      examiner: { id: "examiner", sealedFields: [], sealedActions: [], monitor: unsealed },
      budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
    }),
  ).toThrow("isSealed: true");
});

test("a lesson accepts only new observations from its own unsolved reset, including the closing step", () => {
  const { source, objective } = lesson("guarded", {
    mode: "interactive",
    environment: makeFourRoleEnvironment(),
    trials: trials("steps", { trials: threeTrials, concurrency: 1, maxSteps: 3, timeoutMs: TIMEOUT_MS }),
  });
  const plan = compileProgram(source, objective);
  const trial = { rules: [...source.reducers, ...source.rules] };
  const start = { epoch: "first", observationVersion: "zero", goalAlreadyMet: false };
  const failed = { kind: "stop", disposition: "failure" };
  for (const change of [{ epoch: "" }, { observationVersion: "" }, { goalAlreadyMet: true }]) {
    expect(transition(trial, source.initial, "ready", { ...start, ...change }).intent).toMatchObject(failed);
  }
  const ready = transition(trial, source.initial, "ready", start);
  expect(ready.intent).toMatchObject({ kind: "request", action: "step" });
  expect(transition(trial, ready.state, "ready", start).intent).toMatchObject(failed);
  const next = { epoch: "first", observationVersion: "one" };
  const advanced = transition(trial, ready.state, "advanced", next);
  expect(advanced.intent).toMatchObject({ kind: "request", action: "step" });
  for (const event of [start, next, { epoch: "other", observationVersion: "two" }]) {
    expect(transition(trial, advanced.state, "advanced", event).intent).toMatchObject(failed);
    expect(transition(trial, advanced.state, "closed", event).intent).toMatchObject(failed);
  }
  const closed = { ...next, observationVersion: "two", evidence: "receipt", end: "terminated" };
  expect(transition(trial, advanced.state, "closed", closed).intent).toMatchObject({
    disposition: "success",
  });
  expect(plan.objective.contract?.effects.step?.outcomes.closed).toMatchObject({ epoch: "string" });
});
