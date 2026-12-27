import { expect, test } from "bun:test";
import { evalExpr } from "@seatd/program/expr-eval";
import { expr } from "@seatd/program/expr";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/program/monitor";
import { cap, type Endpoint, port, program } from "@seatd/program/program";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import type { Rule } from "./binding.ts";
import { episode, exercise, prepare } from "./gym.ts";

const input = port("Candidate", { subject: "string" });
const result = port("Finding", { answer: "boolean" });
const verified = port("Verified", { reward: "number", evidence: "string", cleaned: "boolean", end: "string" });
const missing = port("Missing", { reason: "string" });
const inspect = { input: input.schema, outcomes: { Report: result.schema } };
const production = cap.program("production", { cmd: ["real-command"], actions: { inspect } });
const fixture = cap.program("fixture", { cmd: ["isolated"], actions: { inspect } });
const examiner = cap.program("judge", {
  cmd: ["check"],
  actions: { grade: { input: result.schema, outcomes: { Verified: verified.schema, Missing: missing.schema } } },
});
const labels = { examiner, verified, missing };
const review = [
  {
    id: "inspect",
    when: input.name,
    requests: [production.actions.inspect.key],
    intent: {
      kind: "request",
      action: production.actions.inspect.key,
      cap: production.id,
      reads: {},
      payload: { subject: expr.event("subject") },
    },
  },
  {
    id: "report",
    when: "Report",
    emits: [result.name],
    ports: { Finding: result.schema },
    intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
  },
] as const;
const config = { participant: review, input, result, replaces: production, world: fixture, labels };
const trial = exercise("sample", config);

test("ordinary participant binds to a disposable world and a separate verifier with no production grant", () => {
  const host: Rule[] = [
    {
      id: "start",
      when: "program.started",
      emits: [trial.open.name],
      ports: { [trial.open.name]: trial.open.schema },
      intent: { kind: "emit", port: trial.open.name, payload: { subject: expr.event("subject") } },
    },
    { id: "good", when: trial.graded.name, intent: { kind: "stop", disposition: "success" } },
    { id: "bad", when: trial.incomplete.name, intent: { kind: "stop", disposition: "failure" } },
  ];
  const source = program({
    name: "campaign",
    caps: trial.caps,
    specs: trial.specs,
    rules: [...host, ...trial.rules],
  });
  const plan = compileProgram(source);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(JSON.stringify(plan)).not.toContain("real-command");
  expect(JSON.stringify(plan)).not.toContain("production.inspect");
  expect(plan.caps?.map((entry) => entry.id).toSorted()).toEqual(["fixture", "judge"]);
  expect(review[0].intent.action).toBe("production.inspect");
});

test("missing fixture action and forged examiner ports are rejected before dispatch", () => {
  const other = cap.program("sink", { cmd: ["discard"], actions: { publish: inspect } });
  expect(() => exercise("unsafe", { ...config, world: other })).toThrow("Forbidden");
  expect(() =>
    exercise("unsafe", {
      ...config,
      participant: [...review, { ...review[1], id: "leak", when: verified.name }],
    }),
  ).toThrow("sealed");
  expect(() => exercise("unsafe", { ...config, services: [production] })).toThrow("Conflicting");
  expect(() =>
    exercise("unsafe", {
      ...config,
      participant: [{ ...review[0], intent: { kind: "request", action: "judge.grade", reads: {} } }],
    }),
  ).toThrow("Forbidden");
});

test("a combined world substitutes both production bindings even in a choice", () => {
  const sink = cap.program("sink", { cmd: ["remote-write"], actions: { publish: inspect } });
  const world = cap.program("local", { cmd: ["fixture"], actions: { inspect, publish: inspect } });
  const choice = {
    ...review[0],
    requests: ["production.inspect", "sink.publish"],
    intent: {
      kind: "choose",
      field: "changed",
      yes: review[0].intent,
      no: { ...review[0].intent, action: sink.actions.publish.key, cap: sink.id },
    },
  } as const;
  const wrapped = exercise("choice", {
    ...config,
    world,
    replaces: [production, sink],
    participant: { name: "participant", initial: { changed: false }, rules: [choice, review[1]], reducers: [] },
  });
  expect(JSON.stringify(wrapped.rules)).toContain("local.inspect");
  expect(JSON.stringify(wrapped.rules)).toContain("local.publish");
  expect(JSON.stringify(wrapped.caps)).not.toContain("remote-write");
});

test("a valid loss is certified; missing evidence, an unclean world and a late report are not", () => {
  const monitors = trial.specs;
  const starting = advanceMonitors(monitors, initialMonitors(monitors), { event: trial.open.name, payload: {} });
  const checking = advanceMonitors(monitors, starting, { event: "sample.Finding", payload: { answer: false } });
  const payload = { reward: 0, cleaned: true, end: "terminated", evidence: "receipt" };
  const accepted = advanceMonitors(monitors, checking, { event: verified.name, payload });
  expect(uncertifiedMonitors(monitors, accepted)).toEqual([]);
  for (const change of [{ evidence: "" }, { cleaned: false }, { end: "unknown" }]) {
    const invalid = advanceMonitors(monitors, checking, { event: verified.name, payload: { ...payload, ...change } });
    const late = advanceMonitors(monitors, invalid, { event: verified.name, payload });
    expect(uncertifiedMonitors(monitors, late)).not.toEqual([]);
  }
});

test("native and interactive worlds share independent grading and explicit cleanup", () => {
  const limits = { turns: 3, duration: "2m" };
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const cleanup = { input: input.schema, outcomes: { Removed: {} } };
  const native = cap.program("native", {
    cmd: ["native"],
    actions: { episode: { input: input.schema, outcomes: { Finished: result.schema, Lost: {} } }, cleanup },
  });
  const world = cap.program("world", {
    cmd: ["live"],
    actions: {
      reset: { input: input.schema, outcomes: { Ready: observation, Failed: {} } },
      apply: {
        input: observation,
        outcomes: { Step: { ...observation, ...result.schema, terminal: "boolean" }, Interrupted: {} },
      },
      cleanup,
    },
  });
  const opaque = episode("opaque", { world: native, mode: "native", labels, limits });
  const live = episode("live", { world, labels, limits });
  expect(live.timeoutMs).toBe(120_000);
  const step = live.rules.find((rule) => rule.when === "Step");
  if (!(step && "intent" in step && step.intent.kind === "match")) {
    throw new Error("Step must have a reset fence and finite turn guard");
  }
  const [epoch, limit] = step.intent.branches;
  if (!(epoch?.guard && limit?.guard)) {
    throw new Error("Missing episode guards");
  }
  const state = { "live.epoch": "fresh", "live.turns": 3 };
  const event = { epoch: "old", observationVersion: "2", terminal: false };
  expect(evalExpr(epoch.guard, { state, event })).toBe(true);
  expect(evalExpr(limit.guard, { state, event: { ...event, epoch: "fresh" } })).toBe(true);
  expect(evalExpr(limit.guard, { state, event: { ...event, epoch: "fresh", terminal: true } })).toBe(false);
  expect(live.initial).toMatchObject({ "live.turns": 0, "live.epoch": "" });
  expect(opaque.rules[0]).toMatchObject({ intent: { onExit: [{ action: "native.cleanup" }] } });
  expect(live.rules[0]).toMatchObject({ intent: { onExit: [{ action: "world.cleanup" }] } });
  expect(() => episode("invalid", { world: native, limits, labels })).toThrow("available world mode");
});

test("preparation alone publishes an audited manifest without a participant", () => {
  const endpoint: Endpoint = {
    template: { id: "prepare", cwd: "/work", workspace: "isolated", argv: ["prepare"], adapter: "prepare" },
    catalog: { adapter: "prepare", revision: "v1" },
    actions: ["prepare"],
    cleanupMs: 500,
  };
  const prep = prepare("dataset-prep", {
    source: "cases.v1",
    split: "train",
    seed: "master-42",
    timeoutMs: 10_000,
    endpoint,
  });
  expect(compileProgram(prep.source, prep.objective).version).toBe(2);
  const generated = prepare("generated", {
    source: "cases.v1",
    split: "train",
    seed: "master-42",
    generator: "examples.v1",
    timeoutMs: 10_000,
    endpoint: { ...endpoint, actions: ["generate", "audit", "publish"] },
  });
  const plan = compileProgram(generated.source, generated.objective);
  expect(plan.objective.contract?.proof).toBe("published");
  expect(plan.objective.contract?.effects.publish?.input).toEqual({ digest: "string", manifest: "string" });
});
