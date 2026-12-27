import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { evalExpr } from "@seatd/program/expr-eval";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/program/monitor";
import { cap, type Effect, type Endpoint } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { Rule } from "@seatd/signals/types";
import { input, labels, config as participant, result, transition, verified } from "./_exercise.ts";
import type { episode, exercise, prepare, ViewSpec } from "./gym.ts";
import { toSignalSubscription } from "./views.ts";

// Only the expanded data crosses from the authoring process to the host.
function authored<T>(kind: "episode" | "exercise" | "prepare" | "view", name: string, config: unknown): T {
  const author = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { exercise, episode, prepare, view, capture, labels } from "@seatd/gym";
      const { kind, name, config } = await Bun.stdin.json();
      const create = { exercise, episode, prepare, view }[kind];
      if (kind === "view") {
        config.capture = capture(["decisions", "receipts"]);
        config.rules = labels(config.rules);
      }
      console.log(JSON.stringify(create(name, config)));`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(JSON.stringify({ kind, name, config })),
  });
  if (!author.success) {
    throw new Error(author.stderr.toString());
  }
  return JSON.parse(author.stdout.toString());
}

test("a valid loss is certified; missing evidence, an unclean world and a late report are not", () => {
  const trial = authored<ReturnType<typeof exercise>>("exercise", "sample", participant);
  const { specs: monitors } = trial;
  const starting = advanceMonitors(monitors, initialMonitors(monitors), {
    event: trial.open.name,
    payload: {},
  });
  const checking = advanceMonitors(monitors, starting, {
    event: "sample.Finding",
    payload: { answer: false },
  });
  const payload = { reward: 0, cleaned: true, end: "terminated", evidence: "receipt" };
  const accepted = advanceMonitors(monitors, checking, { event: verified.name, payload });
  expect(uncertifiedMonitors(monitors, accepted)).toEqual([]);
  for (const change of [{ evidence: "" }, { cleaned: false }, { end: "unknown" }]) {
    const invalid = advanceMonitors(monitors, checking, {
      event: verified.name,
      payload: { ...payload, ...change },
    });
    const late = advanceMonitors(monitors, invalid, { event: verified.name, payload });
    expect(uncertifiedMonitors(monitors, late)).not.toEqual([]);
  }
});

test("native and interactive worlds share independent grading and explicit cleanup", () => {
  const limits = { turns: 3, duration: "2m" };
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const cleanup: Effect = { input: input.schema, outcomes: { removed: {} } };
  const native = cap.program("native", {
    io: "jsonl",
    cmd: ["native"],
    actions: { episode: { input: input.schema, outcomes: { finished: result.schema, lost: {} } }, cleanup },
  });
  const world = cap.program("world", {
    io: "jsonl",
    cmd: ["live"],
    actions: {
      reset: {
        input: input.schema,
        outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" }, failed: {} },
      },
      apply: {
        input: observation,
        outcomes: { step: { ...observation, ...result.schema, terminal: "boolean" }, interrupted: {} },
      },
      cleanup,
    },
  });
  const opaque = authored<ReturnType<typeof episode>>("episode", "opaque", {
    world: native,
    mode: "native",
    labels,
    limits,
  });
  const live = authored<ReturnType<typeof episode>>("episode", "live", { world, labels, limits });
  const TwoMinutes = 120_000;
  expect(live.timeoutMs).toBe(TwoMinutes);
  const step = live.rules.find((rule) => "intent" in rule && rule.when === "step");
  if (!(step && "intent" in step && step.intent.kind === "match")) {
    throw new Error("Step must have a reset fence and finite turn guard");
  }
  const [epoch, limit] = step.intent.branches;
  if (!(epoch?.guard && limit?.guard)) {
    throw new Error("Missing episode guards");
  }
  const state = { "live.epoch": "fresh", "live.turns": 3, "live.valid": true };
  const event = { epoch: "old", observationVersion: "2", terminal: false };
  expect(evalExpr(epoch.guard, { state, event })).toBe(true);
  expect(evalExpr(limit.guard, { state, event: { ...event, epoch: "fresh" } })).toBe(true);
  expect(evalExpr(limit.guard, { state, event: { ...event, epoch: "fresh", terminal: true } })).toBe(false);
  expect(live.initial).toMatchObject({ "live.turns": 0, "live.epoch": "" });
  expect(opaque.rules[0]).toMatchObject({ intent: { onExit: [{ action: "native.cleanup" }] } });
  expect(live.rules[0]).toMatchObject({ intent: { onExit: [{ action: "world.cleanup" }] } });
  expect(() => authored("episode", "invalid", { world: native, limits, labels })).toThrow(
    "available world mode",
  );
});

test("preparation alone publishes an audited manifest without a participant", () => {
  const endpoint: Endpoint = {
    template: { id: "prepare", cwd: "/work", workspace: "isolated", argv: ["prepare"], adapter: "prepare" },
    catalog: { adapter: "prepare", revision: "v1" },
    actions: ["prepare"],
    cleanupMs: 500,
  };
  const prep = authored<ReturnType<typeof prepare>>("prepare", "dataset-prep", {
    source: "cases.v1",
    split: "train",
    seed: "master-42",
    timeoutMs: 10_000,
    endpoint,
  });
  expect(compileProgram(prep.source, prep.objective).version).toBe(2);
  const generated = authored<ReturnType<typeof prepare>>("prepare", "generated", {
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

test("a view preserves the binding credit policy and cannot infer lineage without its field grant", () => {
  const profile: Rule = {
    on: "check.finished",
    issuer: "checker",
    suite: "suite@1",
    translate: { ok: "pass", error: "fail" },
    label: "result@1",
    values: { pass: 1, fail: 0 },
    credit: { via: "operation.decision", role: "author", policy: "isolated@1" },
  };
  const fields = [
    "input.kind",
    "operation",
    "action",
    "event",
    "issuer",
    "suite",
    "code",
    "subject",
    "version",
    "split",
  ];
  const approved = authored<ViewSpec>("view", "results", {
    subscriber: "scores",
    purpose: "training",
    fields: [...fields, "operation.decision"],
    rules: [profile],
  });
  expect(toSignalSubscription("sample", approved).signals[0]?.profile).toEqual(profile);
  expect(() => toSignalSubscription("sample", { ...approved, fields })).toThrow();
});

test("a post-injection reset that already satisfies the task never hands control to the player", () => {
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const world = cap.program("local", {
    io: "jsonl",
    cmd: ["environment"],
    actions: {
      reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
      apply: {
        input: observation,
        outcomes: { observed: { ...observation, ...result.schema, terminal: "boolean" } },
      },
    },
  });
  const live = authored<ReturnType<typeof episode>>("episode", "sample", {
    world,
    labels,
    limits: { turns: 2, duration: "1m" },
  });
  const ready = live.rules.find((rule) => "intent" in rule && rule.when === "ready");
  if (!(ready && "intent" in ready && ready.intent.kind === "match")) {
    throw new Error("Missing baseline verification");
  }
  const [refusal] = ready.intent.branches;
  if (!refusal?.guard) {
    throw new Error("Missing baseline guard");
  }
  const event = { epoch: "current", observationVersion: "after-injection" };
  expect(evalExpr(refusal.guard, { state: live.initial, event: { ...event, goalAlreadyMet: true } })).toBe(
    true,
  );
  expect(evalExpr(refusal.guard, { state: live.initial, event: { ...event, goalAlreadyMet: false } })).toBe(
    false,
  );
  expect(refusal.intent).toMatchObject({ kind: "emit", port: live.incomplete.name });
});

test("interactive transitions reject any prior revision and stop at the final turn", () => {
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const apply = {
    input: observation,
    outcomes: { step: { ...observation, ...result.schema, terminal: "boolean" } },
  } as const;
  const limits = { turns: 2, duration: "1m" };
  const unchecked = cap.program("unchecked", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: { reset: { input: input.schema, outcomes: { ready: observation } }, apply },
  });
  expect(() => authored("episode", "trial", { world: unchecked, labels, limits })).toThrow("goalAlreadyMet");
  const world = cap.program("world", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: {
      reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
      apply,
    },
  });
  const trial = authored<ReturnType<typeof episode>>("episode", "trial", { world, labels, limits });
  const ready = { epoch: "fresh", observationVersion: "r0", goalAlreadyMet: false };
  const step = { epoch: "fresh", observationVersion: "r1", terminal: false, answer: false };
  const baseline = transition(trial, trial.initial, "ready", ready);
  expect(baseline.intent).toMatchObject({ kind: "request", action: "world.apply" });
  const first = transition(trial, baseline.state, "step", step);
  expect(first.intent).toMatchObject({ kind: "request", action: "world.apply" });
  const rejected = { kind: "emit", port: trial.incomplete.name };
  expect(transition(trial, first.state, "ready", ready).intent).toMatchObject(rejected);
  for (const observationVersion of [ready.observationVersion, step.observationVersion]) {
    const replay = { ...step, observationVersion, terminal: true };
    expect(transition(trial, first.state, "step", replay).intent).toMatchObject(rejected);
  }
  const turnLimit = 258;
  const long = authored<ReturnType<typeof episode>>("episode", "trial", {
    world,
    labels,
    limits: { ...limits, turns: turnLimit },
  });
  let cursor = transition(long, long.initial, "ready", ready);
  for (let turn = 1; turn < turnLimit; turn += 1) {
    cursor = transition(long, cursor.state, "step", { ...step, observationVersion: `r${turn}` });
  }
  expect(cursor.intent).toMatchObject({ kind: "request", action: "world.apply" });
  const repeated = { ...step, terminal: true };
  expect(transition(long, cursor.state, "step", repeated).intent).toMatchObject(rejected);
  const last = { ...step, observationVersion: "r2" };
  const truncated = transition(trial, first.state, "step", last);
  expect(truncated.intent).toMatchObject(rejected);
  const done = transition(trial, first.state, "step", { ...last, terminal: true });
  expect(done.intent).toMatchObject({ kind: "emit", port: "Closed" });
  const late = { ...step, observationVersion: "r3", terminal: true };
  expect(transition(trial, truncated.state, "step", late).intent).toMatchObject(rejected);
  expect(transition(trial, done.state, "step", late).intent).toMatchObject(rejected);
});

test("a custom step cannot reapply after termination or dispatch from an expired observation", () => {
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const world = cap.program("world", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: {
      reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
      apply: { input: observation, outcomes: { step: { ...observation, terminal: "boolean" } } },
    },
  });
  const intent = { kind: "request", action: "world.apply", reads: {} };
  const choose = { id: "choose", when: "ready", requests: ["world.apply"], intent };
  const again = { ...choose, id: "again", when: "step" };
  const config = { world, labels, limits: { turns: 2, duration: "1m" } };
  const trial = authored<ReturnType<typeof episode>>("episode", "trial", {
    ...config,
    rules: [choose, again],
  });
  const ready = { epoch: "new", observationVersion: "initial", goalAlreadyMet: false };
  const baseline = transition(trial, trial.initial, "ready", ready);
  const step = { epoch: "new", observationVersion: "next", terminal: true };
  expect(transition(trial, baseline.state, "step", step).intent).toMatchObject({
    kind: "emit",
    port: trial.incomplete.name,
  });
  const expired = { kind: "awakeable", port: "answer", deadlineMs: 1, onExpire: intent };
  expect(() =>
    authored("episode", "trial", { ...config, rules: [choose, { ...again, intent: expired }] }),
  ).toThrow("timeout");
  const fabricated = { kind: "emit", port: "step" };
  expect(() =>
    authored("episode", "trial", { ...config, rules: [{ ...choose, intent: fabricated }, again] }),
  ).toThrow("sealed port");
});

test("a rebound interactive participant keeps its reset and revision fences with service work between turns", () => {
  const observation = { epoch: "string", observationVersion: "string" } as const;
  const actions = {
    reset: { input: input.schema, outcomes: { ready: { ...observation, goalAlreadyMet: "boolean" } } },
    apply: {
      input: observation,
      outcomes: { step: { ...observation, ...result.schema, terminal: "boolean" } },
    },
  } as const;
  const replaces = cap.program("remote", { io: "jsonl", cmd: ["production"], actions });
  const world = cap.program("local", { io: "jsonl", cmd: ["fixture"], actions });
  const service = cap.program("helper", {
    io: "jsonl",
    cmd: ["service"],
    actions: { plan: { input: {}, outcomes: { planned: observation } } },
  });
  const request = (id: string, when: string, action: string) => ({
    id,
    when,
    requests: [action],
    intent: { kind: "request", action, reads: {} },
  });
  const reset = request("start", input.name, "remote.reset");
  const work = [
    { ...reset, intent: { ...reset.intent, payload: { subject: expr.event("subject") } } },
    request("select", "ready", "helper.plan"),
    request("execute", "planned", "remote.apply"),
    {
      ...request("repeat", "step", "helper.plan"),
      emits: [result.name],
      ports: { [result.name]: result.schema },
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.event("terminal"),
            intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
          },
          { intent: request("plan", "step", "helper.plan").intent },
        ],
      },
    },
  ];
  const trial = authored<ReturnType<typeof episode>>("episode", "play", {
    participant: work,
    input,
    result,
    replaces,
    world,
    services: [service],
    labels,
    limits: { turns: 2, duration: "1m" },
  });
  const ready = { epoch: "epoch", observationVersion: "v0", goalAlreadyMet: false };
  const rejected = { kind: "emit", port: trial.incomplete.name };
  expect(transition(trial, trial.initial, "ready", { ...ready, goalAlreadyMet: true }).intent).toMatchObject(
    rejected,
  );
  const first = transition(trial, trial.initial, "ready", ready);
  expect(first.intent).toMatchObject({ action: "helper.plan" });
  const applied = transition(trial, first.state, "planned", ready);
  expect(applied.intent).toMatchObject({ action: "local.apply" });
  const event = { ...ready, observationVersion: "v1", terminal: false };
  const second = transition(trial, first.state, "step", event);
  expect(second.intent).toMatchObject({ action: "helper.plan" });
  expect(transition(trial, second.state, "planned", ready).intent).toMatchObject(rejected);
  expect(transition(trial, second.state, "planned", event).intent).toMatchObject({ action: "local.apply" });
  expect(transition(trial, second.state, "step", event).intent).toMatchObject(rejected);
  expect(
    transition(trial, second.state, "step", { ...event, observationVersion: "v2" }).intent,
  ).toMatchObject(rejected);
  const resetAndGrade = 2;
  const requestsPerTurn = 2;
  expect(trial.limit).toBeGreaterThanOrEqual(resetAndGrade + requestsPerTurn * 2);
});
