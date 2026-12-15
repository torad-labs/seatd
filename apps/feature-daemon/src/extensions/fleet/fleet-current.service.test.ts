import { expect, test } from "bun:test";
import type { FleetTask } from "@seatd/protocol/fleet";
import { currentWorkOf } from "./fleet-current.service.ts";

const base: FleetTask = {
  id: "build",
  seat: "worker",
  seatId: "seat_3",
  goal: "parser changes",
  criteria: "parser tests",
  attempt: 2,
  state: "working",
  dependsOn: [],
  createdAt: 10,
  updatedAt: 20,
  workingMs: 5,
  blockedMs: 0,
  corrections: 1,
};
const live = "seat_9";
const progress = { revision: 3, failedCount: 0 };
const BUDGET = 100;
const UNDER = 99;
const OVER = 250;
const OVERLONG = 300;

test("an active claim shows its pinning fields, its two labels and its counts, and nothing else", () => {
  const work = currentWorkOf(
    {
      ...base,
      artifact: "abc1234",
      reason: "private reason",
      verifier: "someone",
      messageId: "m-1",
      parent: "ship",
      tokens: 40,
      costUsd: 1.5,
    },
    live,
    progress,
  );
  expect(work).toEqual({
    id: "build",
    seatId: live,
    attempt: 2,
    revision: 3,
    updatedAt: 20,
    goal: "parser changes",
    criteria: "parser tests",
    state: "working",
    pendingCount: 0,
    failedCount: 0,
    budgetExhausted: false,
  });
  expect(Object.keys(work ?? {})).toEqual([
    "id",
    "seatId",
    "attempt",
    "revision",
    "updatedAt",
    "goal",
    "criteria",
    "state",
    "pendingCount",
    "failedCount",
    "budgetExhausted",
  ]);
});

test("only the four claimed states show; a released, closed or ended attempt shows nothing", () => {
  const shown = (["pending", "assigned", "working", "blocked"] as const).map(
    (state) => currentWorkOf({ ...base, state }, live, progress)?.state,
  );
  expect(shown).toEqual(["pending", "assigned", "working", "blocked"]);
  for (const state of ["reported", "verified", "failed", "cancelled"] as const) {
    expect(currentWorkOf({ ...base, state }, live, progress)).toBeUndefined();
  }
});

test("a pending task counts its unmet prerequisites without naming them", () => {
  const work = currentWorkOf(
    { ...base, state: "pending", dependsOn: ["lint", "test", "docs"], pendingOn: ["lint", "docs"] },
    live,
    { ...progress, failedCount: 1 },
  );
  expect(work).toMatchObject({ state: "pending", pendingCount: 2, failedCount: 1 });
  expect(JSON.stringify(work)).not.toContain("lint");
  expect(JSON.stringify(work)).not.toContain("docs");
  expect(currentWorkOf({ ...base, dependsOn: ["lint"] }, live, progress)?.pendingCount).toBe(0);
});

test("the budget is exhausted exactly where work, retry and dispatch would refuse it", () => {
  const exhausted = (budgetTokens: number | undefined, tokens: number | undefined): boolean | undefined =>
    currentWorkOf(
      {
        ...base,
        ...(budgetTokens !== undefined && { budgetTokens }),
        ...(tokens !== undefined && { tokens }),
      },
      live,
      progress,
    )?.budgetExhausted;
  expect(exhausted(undefined, OVER)).toBe(false);
  expect(exhausted(BUDGET, undefined)).toBe(false);
  expect(exhausted(BUDGET, UNDER)).toBe(false);
  expect(exhausted(BUDGET, BUDGET)).toBe(true);
  expect(exhausted(BUDGET, OVER)).toBe(true);
});

test("a row the wire contract would refuse is not shown", () => {
  expect(currentWorkOf({ ...base, goal: "two\nlines" }, live, progress)).toBeUndefined();
  expect(currentWorkOf({ ...base, criteria: "x".repeat(OVERLONG) }, live, progress)).toBeUndefined();
  expect(currentWorkOf({ ...base, id: "bad id" }, live, progress)).toBeUndefined();
  expect(currentWorkOf(base, "worker", progress)).toBeUndefined();
  expect(currentWorkOf(base, live, { revision: 0, failedCount: 0 })).toBeUndefined();
  expect(currentWorkOf(base, live, { revision: 1, failedCount: 1 })).toBeUndefined();
});
