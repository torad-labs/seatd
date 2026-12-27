import { expect, test } from "bun:test";
import { refusalFor, routeAction } from "@seatd/program/authority";
import { fragment } from "@seatd/program/fragments";
import { cap, program } from "@seatd/program/program";
import { compileProgram, verifyReactions } from "@seatd/program/reactions";
import { authored, config, hosted, inspect, result, review } from "./_exercise.ts";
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
  expect(routeAction(restored.objective, "fixture.publish")).toBeUndefined();
  expect(refusalFor(restored.objective, "fixture.publish")).toEqual({
    event: "denied",
    payload: { action: "fixture.publish", reason: "forbidden" },
  });
  expect(restored.bank.denied?.intent).toMatchObject({ action: "fixture.inspect" });
  expect(routeAction(restored.objective, "fixture.inspect")).toBe("fixture.inspect");
  expect(JSON.stringify(plan)).not.toContain("repository.publish");
  const missing = { ...participant, routes: [{ action, forbid: true, refusal: "unknown" }] };
  expect(() => authored("exercise", "invalid", { ...options, participant: missing })).toThrow("refusal");
});
