import { expect, test } from "bun:test";
import { CompilerError, compile } from "./_compiler.ts";
import { fragment } from "./fragments.ts";
import { cap, on, program, reduce } from "./program.types.ts";
import { type CheckObjective, type Policy, verifyReactions } from "./reactions.policy.ts";

const SERVICE_QUEUE = 4;
const MULTI_LIMIT = 6;
const MULTI_TIMEOUT_MS = 5000;

const runnerSvc = cap.service("jevSvc", {
  access: "shared",
  cmd: ["jev-runner"],
  io: "jsonl",
  revision: "v1",
  capacity: 2,
  queue: SERVICE_QUEUE,
  actions: {
    decide: { input: {}, outcomes: { decided: { option: "string" } } },
    rank: { input: {}, outcomes: { ranked: { option: "string" } } },
  },
});

const workerCap = cap.program("worker", {
  cmd: ["worker"],
  io: "jsonl",
  actions: {
    prepare: { input: {}, outcomes: { prepared: { complexity: "string", risk: "string" } } },
    planWork: { input: { style: "string" }, outcomes: { planned: {} } },
    executeWork: { input: { style: "string" }, outcomes: { finished: {} } },
  },
});

const multiSource = program({
  name: "multi-policy",
  caps: [workerCap, runnerSvc],
  limit: MULTI_LIMIT,
  timeoutMs: MULTI_TIMEOUT_MS,
  initial: {
    complexity: "low",
    risk: "low",
    fastStyle: "fast",
    deepStyle: "deep",
    safeStyle: "safe",
    boldStyle: "bold",
  },
  reducers: [reduce({ id: "savePrep", when: "prepared" }, { complexity: "complexity", risk: "risk" })],
  rules: [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("worker.prepare", {})),
    on({ id: "routePlan", when: "prepared", chooses: ["planMove"] }, ({ chooseMenu, request }) =>
      chooseMenu("planMove", {
        context: ["complexity"],
        options: {
          fast: request("worker.planWork", { style: "fastStyle" }),
          deep: request("worker.planWork", { style: "deepStyle" }),
        },
      }),
    ),
    on({ id: "execGate", when: "planned", chooses: ["execMove"] }, ({ chooseMenu, request }) =>
      chooseMenu("execMove", {
        context: ["risk"],
        options: {
          safe: request("worker.executeWork", { style: "safeStyle" }),
          bold: request("worker.executeWork", { style: "boldStyle" }),
        },
      }),
    ),
    on({ id: "done", when: "finished" }, ({ stop }) => stop("success")),
  ],
});

const planPolicy: Policy = {
  rule: "routePlan",
  role: "planner",
  checkpoint: "planner-v1",
  visible: ["complexity"],
  limit: 2,
  mode: "model",
  runner: { kind: "capability", cap: "jevSvc" },
};

const execPolicy: Policy = {
  rule: "execGate",
  role: "router",
  checkpoint: "router-v1",
  visible: ["risk"],
  limit: 1,
  mode: "shadow",
  runner: {
    kind: "http",
    url: "http://127.0.0.1:9999/v1/decide",
    headers: { "x-zeta": "2", "x-alpha": "1" },
  },
};

test("compiles and verifies multiple policies in canonical rule order with pinned runners", () => {
  const plan = compile("program", { ...multiSource, policies: [planPolicy, execPolicy] });
  expect(plan.objective.policy).toBeUndefined();
  expect(plan.objective.policies?.map((entry) => entry.rule)).toEqual(["execGate", "routePlan"]);
  const pinnedHttp = plan.objective.policies?.[0]?.runner;
  expect(pinnedHttp).toEqual({
    kind: "http",
    url: "http://127.0.0.1:9999/v1/decide",
    headers: { "x-alpha": "1", "x-zeta": "2" },
  });
  const roundTripped = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  expect(roundTripped).toEqual(plan);
});

function makePolicyFragment(
  instance: string,
  options: {
    readonly rule: string;
    readonly role: string;
    readonly key: "complexity" | "risk";
    readonly when: string;
    readonly isTerminal: boolean;
  },
): ReturnType<typeof fragment> {
  const extraRules: ReturnType<typeof on>[] = [];
  if (options.isTerminal) {
    extraRules.push(on({ id: "end", when: "finished" }, ({ stop }) => stop("success")));
  }
  return fragment(
    instance,
    program({
      name: `${instance}-part`,
      caps: [workerCap],
      policy: {
        rule: options.rule,
        role: options.role,
        checkpoint: `${instance}-ckpt`,
        visible: [options.key],
        limit: 1,
        mode: "control",
      },
      initial: { [options.key]: "low", styleA: "a", styleB: "b" },
      rules: [
        on({ id: options.rule, when: options.when, chooses: ["m"] }, ({ chooseMenu, request }) =>
          chooseMenu("m", {
            context: [options.key],
            options: {
              a: request("worker.planWork", { style: "styleA" }),
              b: request("worker.planWork", { style: "styleB" }),
            },
          }),
        ),
        ...extraRules,
      ],
    }),
  );
}

test("composing fragments with distinct singular policies produces canonical plural policies", () => {
  const firstFrag = makePolicyFragment("first", {
    rule: "pickPlan",
    role: "planner",
    key: "complexity",
    when: "program.started",
    isTerminal: false,
  });
  const secondFrag = makePolicyFragment("second", {
    rule: "pickExec",
    role: "router",
    key: "risk",
    when: "planned",
    isTerminal: true,
  });
  const merged = compile("fragment", "combined", [secondFrag, firstFrag], { terminals: ["second"] });
  expect(merged.policy).toBeUndefined();
  expect(merged.policies?.map((entry) => entry.rule)).toEqual(["first.pickPlan", "second.pickExec"]);
});

test("rejects conflicting policy+policies, duplicate rules, human autonomous parks, and bad runners", () => {
  const derived = compile("program", { ...multiSource, policies: [planPolicy, execPolicy] }).objective;
  const bothDeclared: CheckObjective = { ...derived, policy: planPolicy, policies: [execPolicy] };
  expect(() => compile("program", multiSource, bothDeclared)).toThrow(CompilerError);
  expect(() => compile("program", { ...multiSource, policies: [] })).toThrow(CompilerError);
  expect(() => compile("program", { ...multiSource, policies: [planPolicy, planPolicy] })).toThrow(
    CompilerError,
  );
  const humanInAuto: Policy = { ...execPolicy, mode: "human" };
  expect(() => compile("program", { ...multiSource, policies: [planPolicy, humanInAuto] })).toThrow(
    "UNBOUNDED_PARK",
  );
  const missingCap: Policy = { ...planPolicy, runner: { kind: "capability", cap: "missingSvc" } };
  const { effects: _effects, ...withoutEffects } = multiSource;
  const withoutRunnerSvc = program({ ...withoutEffects, caps: [workerCap] });
  expect(() => compile("program", { ...withoutRunnerSvc, policies: [missingCap, execPolicy] })).toThrow(
    "must declare action decide",
  );
  const missingAction: Policy = {
    ...planPolicy,
    runner: { kind: "capability", cap: "jevSvc", action: "undeclared" },
  };
  expect(() => compile("program", { ...multiSource, policies: [missingAction, execPolicy] })).toThrow(
    "must declare action undeclared",
  );
  const badHttp: Policy = { ...execPolicy, runner: { kind: "http", url: "ftp://bad" } };
  expect(() => compile("program", { ...multiSource, policies: [planPolicy, badHttp] })).toThrow(
    "HTTP policy runner URL",
  );
  const badJsonl: Policy = { ...execPolicy, runner: { kind: "jsonl", cmd: [] } };
  expect(() => compile("program", { ...multiSource, policies: [planPolicy, badJsonl] })).toThrow(
    "JSONL policy runner",
  );
});
