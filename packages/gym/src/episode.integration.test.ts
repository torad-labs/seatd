import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { cap, type RequestIntent } from "@seatd/program/program";
import { authored, input, labels, result, transition } from "./_exercise.ts";
import type { Rule } from "./binding.ts";
import type { episode } from "./gym.ts";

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

function request(id: string, when: string, action: string): Rule & { intent: RequestIntent } {
  return { id, when, requests: [action], intent: { kind: "request", action, reads: {} } };
}

function reboundTrial(): ReturnType<typeof episode> {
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
  return authored<ReturnType<typeof episode>>("episode", "play", {
    participant: work,
    input,
    result,
    replaces,
    world,
    services: [service],
    labels,
    limits: { turns: 2, duration: "1m" },
  });
}

test("a rebound interactive participant keeps its reset and revision fences with service work between turns", () => {
  const trial = reboundTrial();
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
