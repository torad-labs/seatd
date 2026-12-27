import { expect, test } from "bun:test";
import { routeAction } from "@seatd/program/authority";
import { expr } from "@seatd/program/expr";
import { fragment } from "@seatd/program/fragments";
import { cap, program, type RequestIntent } from "@seatd/program/program";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import { authored, config, hosted, inspect, result, review, transition } from "./_exercise.ts";
import type { episode } from "./gym.ts";

const limits = { turns: 2, duration: "1m" };

test("a limited review uses its ordinary apply unchanged, without a reset protocol", () => {
  const actions = { apply: inspect };
  const replaces = cap.program("repository", { io: "jsonl", cmd: ["remote"], actions });
  const world = cap.program("fixture", { io: "jsonl", cmd: ["local"], actions });
  const action = replaces.actions.apply.key;
  const participant = fragment(
    "review",
    program({
      name: "review",
      caps: [replaces],
      rules: [
        {
          ...review[0],
          requests: [action],
          intent: { ...review[0].intent, action, cap: replaces.id },
        },
        review[1],
      ],
    }),
  );
  const original = structuredClone(participant);
  const options = { ...config, participant, replaces, world, limits };
  for (const kind of ["exercise", "episode"] as const) {
    const trial = authored<ReturnType<typeof episode>>(kind, "ordinary", options);
    const plan = compileProgram(hosted(trial));
    expect(plan.bank["ordinary.Candidate"]?.intent).toMatchObject({
      kind: "request",
      action: "fixture.apply",
    });
    expect(plan.objective.contract?.effects["fixture.apply"]?.outcomes).toEqual(inspect.outcomes);
    expect(JSON.stringify(plan)).not.toContain("repository.apply");
    expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  }
  expect(participant).toEqual(original);
  expect(() => authored("exercise", "explicit", { ...options, mode: "interactive" })).toThrow("reset");
});

function minimalPlan(trial: ReturnType<typeof episode>): ReturnType<typeof compileProgram> {
  return compileProgram(
    program({
      name: "minimal",
      caps: trial.caps,
      specs: trial.specs,
      rules: [
        {
          id: "begin",
          when: "program.started",
          emits: [trial.open.name],
          ports: { [trial.open.name]: trial.open.schema },
          intent: { kind: "emit", port: trial.open.name, payload: { subject: expr.event("subject") } },
        },
        ...trial.rules,
        { id: "complete", when: trial.graded.name, intent: { kind: "stop", disposition: "success" } },
        { id: "fail", when: trial.incomplete.name, intent: { kind: "stop", disposition: "failure" } },
      ],
    }),
  );
}

test("a contracted participant veto delivers the fixture refusal and leaves a viable review path", () => {
  const publish = {
    input: inspect.input,
    outcomes: { stored: result.schema, denied: { action: "string", reason: "string" } },
  } as const;
  const actions = { publish, inspect };
  const replaces = cap.program("repository", { io: "jsonl", cmd: ["remote"], actions });
  const world = cap.program("fixture", { io: "jsonl", cmd: ["local"], actions });
  const action = replaces.actions.publish.key;
  const participant = program({
    name: "review",
    caps: [replaces],
    routes: [{ action, forbid: true, refusal: "denied" }],
    rules: [
      { ...review[0], requests: [action], intent: { ...review[0].intent, action, cap: replaces.id } },
      {
        id: "recover",
        when: "denied",
        requests: [replaces.actions.inspect.key],
        intent: {
          kind: "request",
          action: replaces.actions.inspect.key,
          cap: replaces.id,
          reads: {},
          payload: { subject: { op: "event", path: ["reason"] } },
        },
      },
      { ...review[1], id: "stored", when: "stored" },
      review[1],
    ],
  });
  const options = { ...config, participant, replaces, world, limits };
  const trial = authored<ReturnType<typeof episode>>("exercise", "scoped", options);
  const plan = compileProgram(hosted(trial));
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  expect(restored.objective.contract?.effects["fixture.publish"]).toBeUndefined();
  expect(restored.bank["scoped.Candidate"]?.intent).toMatchObject({
    kind: "emit",
    port: "scoped.refusal.denied",
    payload: { action: expr.lit("repository.publish"), reason: expr.lit("forbidden") },
  });
  expect(restored.bank["scoped.refusal.denied"]?.intent).toMatchObject({ action: "fixture.inspect" });
  const minimal = minimalPlan(trial);
  expect(minimal.bank["scoped.Candidate"]?.intent).toEqual(restored.bank["scoped.Candidate"]?.intent);
  expect(routeAction(restored.objective, "fixture.inspect")).toBe("fixture.inspect");
  expect(plan.caps?.some((capability) => capability.id === replaces.id)).toBe(false);
  const missing = { ...participant, routes: [{ action, forbid: true, refusal: "unknown" }] };
  expect(() => authored("exercise", "invalid", { ...options, participant: missing })).toThrow("refusal");
});

test("a shared fixture can publish for staging while a vetoed proposal emits only a refusal", () => {
  const actions = {
    publish: { input: inspect.input, outcomes: { stored: result.schema, denied: { reason: "string" } } },
  } as const;
  const stage = cap.program("staging", { io: "jsonl", cmd: ["stage"], actions });
  const release = cap.program("release", { io: "jsonl", cmd: ["release"], actions });
  const world = cap.program("fixture", { io: "jsonl", cmd: ["fixture"], actions });
  function proposal(capability: typeof stage): RequestIntent {
    return {
      ...review[0].intent,
      cap: capability.id,
      action: capability.actions.publish.key,
    };
  }
  const participant = program({
    name: "publish",
    caps: [stage, release],
    routes: [{ action: release.actions.publish.key, forbid: true, refusal: "denied" }],
    rules: [
      {
        ...review[0],
        requests: [stage.actions.publish.key, release.actions.publish.key],
        intent: {
          kind: "match",
          branches: [
            { guard: expr.eq(expr.event("subject"), expr.lit("preview")), intent: proposal(stage) },
            { intent: proposal(release) },
          ],
        },
      },
      { ...review[1], when: "stored" },
      {
        ...review[1],
        id: "declined",
        when: "denied",
        intent: { kind: "emit", port: result.name, payload: { answer: expr.lit(false) } },
      },
    ],
  });
  const trial = authored<ReturnType<typeof episode>>("exercise", "shared", {
    ...config,
    participant,
    replaces: [stage, release],
    world,
    limits,
  });
  const plan = compileProgram(hosted(trial));
  expect(routeAction(plan.objective, "fixture.publish")).toBe("fixture.publish");
  expect(transition(trial, trial.initial, "shared.Candidate", { subject: "preview" }).intent).toMatchObject({
    kind: "request",
    action: "fixture.publish",
  });
  expect(transition(trial, trial.initial, "shared.Candidate", { subject: "commit" }).intent).toMatchObject({
    kind: "emit",
    port: "shared.refusal.denied",
    payload: { reason: expr.lit("forbidden") },
  });
  expect(plan.bank.denied?.intent).toMatchObject({ kind: "emit", port: "shared.refusal.denied" });
});
