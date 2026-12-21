import { expect, test } from "bun:test";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { verifyPlan } from "@seatd/workflow/verify";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { planOf, running, WAIT, worker } from "./_fixtures.ts";
import { expire, fail, fence, settle } from "./advance.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { decodeRecovery } from "./resolver.policy.ts";

const RESOLVER = { pool: ["peer", "worker"], attempts: 3, deadlineMs: 40 };
const PLAN: WorkflowPlan = { ...planOf({ work: worker("done") }), resolver: RESOLVER };

function sent(run: Graph): Effect {
  const effect = fence(run, run.effects.at(-1)?.id ?? "");
  effect.state = "actuated";
  return effect;
}

function died(run: Graph, effect: Effect): void {
  fail(run, effect, { at: 1, reason: "capture ended", isUncertain: true });
}

test("a lost worker leaves an assigned case, fenced until its old owner retires", () => {
  const run = running("died", PLAN);
  const first = sent(run);
  first.journal = "/private/attempt.jsonl";
  died(run, first);
  const next = run.effects.at(-1);
  expect(next).toMatchObject({ kind: "escalation", state: "intended", session: "peer" });
  expect(() => sent(run)).toThrow("retiring");
  first.cleanup = "settled";
  const resolver = sent(run);
  expect(JSON.parse(brief(run, resolver))).toMatchObject({
    node: "work",
    reason: "capture ended",
    journal: first.journal,
    inputs: [],
  });
  expect(() => died(run, first)).toThrow("stale attempt");
  settle(run, resolver, {
    at: 2,
    evidence: "receipt",
    result: { outcome: "accepted", output: { value: "ok" } },
  });
  expect(run.status).toBe("end");
  expect(run.accepted).toHaveLength(1);
});

test("a decision with a bad answer moves through its own pool before exhausting", () => {
  const run = running("pool", {
    ...planOf({
      work: {
        ...WAIT,
        kind: "decide",
        pool: ["worker", "peer"],
        outcomes: ["go"],
        edges: [{ outcome: "go", target: "done" }],
      },
    }),
    resolver: RESOLVER,
  });
  const first = sent(run);
  expect(first.session).toBe("worker");
  died(run, first);
  first.cleanup = "settled";
  const next = sent(run);
  expect(next.session).toBe("peer");
  died(run, next);
  expect(run.status).toBe("abort");
});

test("deadlines and arbitrary failed sessions never strand an unattended attempt", () => {
  // Exhaust every combination of a crash and a deadline across the worker and its resolver budget.
  const count = RESOLVER.attempts + 1;
  for (let scenario = 0; scenario < 2 ** count; scenario += 1) {
    const run = running("expiry", PLAN);
    for (let index = 0; index < count; index += 1) {
      const current = sent(run);
      if (Math.floor(scenario / 2 ** index) % 2 === 1) {
        died(run, current);
      } else {
        expire(run, current.deadline);
      }
      current.cleanup = "settled";
      const hasWork = run.effects.some(
        (effect) => effect.state === "intended" && Number.isFinite(effect.deadline),
      );
      expect(run.status !== "running" || hasWork).toBe(true);
    }
    expect(run.status).toBe("abort");
    expect(run.cases.filter((entry) => !(entry.isWithdrawn || entry.answer))).toEqual([]);
  }
});

test("case cursors see committed openings and expirations, not a transaction rolled back", async () => {
  using store = new WorkflowStore(":memory:");
  const run = running("events", PLAN);
  store.create(run);
  const event = store.nextCase(run.id, 0);
  expect(() =>
    store.update(run.id, (draft) => {
      died(draft, sent(draft));
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  store.update(run.id, (draft) => died(draft, sent(draft)));
  expect(await event).toMatchObject({ cursor: 1, event: { kind: "opened", id: "0:0" } });
  store.update(run.id, (draft) => expire(draft, WAIT.deadlineMs));
  expect(await store.nextCase(run.id, 1)).toMatchObject({ cursor: 2, event: { kind: "expired", id: "0:0" } });
});

test("resolver replies cannot invent an outcome; a retry consumes the remaining worker budget", () => {
  const run = running("retry", PLAN);
  const first = sent(run);
  died(run, first);
  first.cleanup = "settled";
  const resolver = sent(run);
  expect(() =>
    decodeRecovery(
      run,
      resolver,
      JSON.stringify({ action: "substitute", outcome: "fake", output: { value: "ok" } }),
    ),
  ).toThrow("undeclared");
  const reply = decodeRecovery(run, resolver, JSON.stringify({ action: "retry" }));
  settle(run, resolver, { ...reply, at: 2, evidence: "retry" });
  resolver.cleanup = "settled";
  const retry = sent(run);
  expect(retry.session).toBe("worker");
  died(run, retry);
  retry.cleanup = "settled";
  settle(run, sent(run), { ...reply, at: 3, evidence: "second retry" });
  expect(run.status).toBe("abort");
});

test("workflow check rejects an empty, unbounded or undeclared resolver", () => {
  expect(verifyPlan(PLAN).ok).toBe(true);
  for (const bad of [{ pool: [] }, { pool: ["missing"] }, { attempts: 0 }, { deadlineMs: 0 }]) {
    expect(verifyPlan({ ...PLAN, resolver: { ...RESOLVER, ...bad } }).ok).toBe(false);
  }
});
