import { expect, test } from "bun:test";
import { planOf, running, STEP, WAIT, worker } from "./_fixtures.ts";
import { advance, expire, fail, fence, resolveCase, settle } from "./advance.machine.ts";
import { newRun, stopRun } from "./graph.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";

function act(run: Graph, index = 0): Effect {
  const effect = run.effects[index];
  if (effect === undefined) {
    throw new Error("missing intent");
  }
  return fence(run, effect.id);
}

const success = { at: 1, evidence: "receipt", result: { outcome: "accepted", output: { value: "ok" } } };

test("a stale attempt cannot settle after retry and uncertainty cannot trigger a blind retry", () => {
  const run = running("first");
  const first = act(run);
  fail(run, first, { at: 1, reason: "refusal", isUncertain: false });
  expect(() => settle(run, first, success)).toThrow("stale");
  fail(run, act(run, 1), { at: 2, reason: "lost reply", isUncertain: true });
  expect(run.cases[0]?.reason).toBe("lost reply");
  expect(run.effects).toHaveLength(2);
});

test("a fired effect cannot be fenced again after recovery or an expired deadline", () => {
  const run = running("expired");
  const effect = act(run);
  expect(() => fence(run, effect.id)).toThrow("fenced");
  effect.fleetAttempt = 1;
  expire(run, effect.deadline);
  expect(effect.state).toBe("uncertain");
  expect(() => settle(run, effect, success)).toThrow("stale");
  expect(run.cases).toHaveLength(1);
});

test("a session that was never given its input has its step tried again at the deadline", () => {
  const run = running("unsent");
  const effect = act(run);
  expire(run, effect.deadline);
  expect(effect).toMatchObject({ state: "settled", cleanup: "required" });
  expect(run.effects).toMatchObject([{}, { state: "intended", attempt: 2 }]);
  expect(run.cases).toBeEmpty();
});

test("a read-only wait retries on deadline, revokes on cancel and cannot accept a late event", () => {
  const watch = planOf({
    work: {
      ...WAIT,
      kind: "observe",
      directory: "/private/pipe",
      source: "external",
      after: 0,
      fact: "progress",
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
  const run = running("watch", watch);
  const first = act(run);
  expire(run, first.deadline);
  const second = act(run, 1);
  expect(() => settle(run, first, success)).toThrow("stale");
  stopRun(run, { status: "cancelled" });
  expect(second.state).toBe("revoked");
  expect(second.cleanup).toBeUndefined();
  expect(() => settle(run, second, success)).toThrow("stale");
  expect(run.accepted).toBeEmpty();
});

test("a gate freezes exact versions and a negative verdict cannot authorize a protected step", () => {
  const plan = planOf({
    work: worker("gate"),
    gate: {
      ...WAIT,
      kind: "human",
      role: "reviewer",
      result: { approved: "boolean" },
      protects: [{ node: "work", field: "value" }],
      edges: [
        { outcome: "approved", target: "lock" },
        { outcome: "rejected", target: "done" },
      ],
    },
    lock: { ...worker("done"), requires: ["gate"] },
  });
  const run = running("gate", plan);
  settle(run, act(run), success);
  const request = {
    at: 2,
    actor: { kind: "role", role: "reviewer" },
    result: { outcome: "approved", output: { approved: false } },
  } as const;
  expect(() => resolveCase(run, "1:0", request)).toThrow("contradicts");
  expect(() => resolveCase(run, "1:0", { ...request, actor: { kind: "role", role: "other" } })).toThrow(
    "resolver",
  );
  resolveCase(run, "1:0", { ...request, result: { outcome: "rejected", output: { approved: false } } });
  expect(run.status).toBe("end");
  expect(run.effects).toHaveLength(1);
  expect(() => resolveCase(run, "1:0", request)).toThrow("not open");
});

test.each(["all", "any"] as const)("only committed %s join outputs reach the successor", (mode) => {
  const plan = planOf({
    work: {
      ...STEP,
      kind: "fork",
      join: "join",
      edges: [
        { outcome: "left", target: "left" },
        { outcome: "right", target: "right" },
      ],
    },
    left: worker("join"),
    right: worker("join", "peer"),
    join: {
      ...WAIT,
      kind: "join",
      mode,
      members: ["left", "right"],
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
  const run = newRun(plan, { id: mode, at: 0 });
  advance(run, 0);
  const left = act(run);
  settle(run, act(run, 1), success);
  const before = run.status;
  const finish = (): void => settle(run, left, success);
  const expected = { all: "running", any: "end" } as const;
  expect(before).toBe(expected[mode]);
  if (mode === "all") {
    finish();
  }
  expect(finish).toThrow("stale");
  expect(run.accepted.at(-1)?.output.left !== undefined).toBe(mode === "all");
  expect(run.status).toBe("end");
  expect(run.accepted.at(-1)?.output.right).toEqual({ value: "ok" });
});
