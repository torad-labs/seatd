import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { cap, program } from "@seatd/program/program";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import { authored, config, inspect, production, review, verified } from "./_exercise.ts";
import { gymConsumer } from "./_gym-consumer.ts";
import type { Rule } from "./binding.ts";
import { episode, exercise } from "./gym.ts";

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
  const other = cap.program("sink", { io: "jsonl", cmd: ["discard"], actions: { publish: inspect } });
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
  const sink = cap.program("sink", { io: "jsonl", cmd: ["remote-write"], actions: { publish: inspect } });
  const world = cap.program("local", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: { inspect, publish: inspect },
  });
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
    participant: {
      name: "participant",
      initial: { changed: false },
      rules: [choice, review[1]],
      reducers: [],
    },
  });
  expect(JSON.stringify(wrapped.rules)).toContain("local.inspect");
  expect(JSON.stringify(wrapped.rules)).toContain("local.publish");
  expect(JSON.stringify(wrapped.caps)).not.toContain("remote-write");
});

test("a bounded episode accepts the unchanged production participant and isolates its actions", () => {
  const limits = { turns: 3, duration: "15s" };
  const before = structuredClone(review);
  const wrapped = episode("session", { ...config, limits });
  expect(gymConsumer({ limits })).toEqual(JSON.parse(JSON.stringify(wrapped)));
  const durationMs = 15_000;
  const actionLimit = 5;
  expect(exercise("session", { ...config, limits })).toEqual(wrapped);
  expect(wrapped.timeoutMs).toBe(durationMs);
  expect(wrapped.limit).toBe(actionLimit);
  expect(review).toEqual(before);
  expect(JSON.stringify(wrapped)).not.toContain("real-command");
  expect(() => episode("session", { ...config, limits, world: production })).toThrow("Conflicting");
});

test("participant redirects select the corresponding local operation before substitution", () => {
  const sender = cap.program("sender", {
    io: "jsonl",
    cmd: ["remote"],
    actions: { send: inspect, preview: inspect },
  });
  const world = cap.program("sandbox", {
    io: "jsonl",
    cmd: ["fixture"],
    actions: { send: inspect, preview: inspect },
  });
  const inspectRule = {
    ...review[0],
    requests: [sender.actions.send.key],
    intent: { ...review[0].intent, cap: sender.id, action: sender.actions.send.key },
  };
  const wrapped = authored<ReturnType<typeof exercise>>("exercise", "route", {
    ...config,
    replaces: sender,
    world,
    participant: {
      name: "worker",
      initial: {},
      reducers: [],
      rules: [inspectRule, review[1]],
      routes: [{ action: sender.actions.send.key, redirect: sender.actions.preview.key }],
    },
  });
  expect(wrapped.rules.find((rule) => rule.when === "route.Candidate")).toMatchObject({
    intent: { action: "sandbox.preview", cap: "sandbox" },
  });
  expect(wrapped.caps.find(({ id }) => id === world.id)?.operations).not.toHaveProperty("send");
});
