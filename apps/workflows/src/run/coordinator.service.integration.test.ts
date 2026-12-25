import { expect, test } from "bun:test";
import type { ActivityEffect } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { planOf, WAIT } from "./_fixtures.ts";
import { advance, fail, fence } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun, stopRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";
import { nodeOf } from "./values.policy.ts";

const LIMIT_MS = 30_000;
const RESULT = [
  "const {id, fingerprint} = JSON.parse(await Bun.stdin.text());",
  'await Bun.stdout.write(JSON.stringify({outcome:"accepted", output:{id, fingerprint}}));',
].join("\n");

function activity(id: string, effect: ActivityEffect, code = RESULT): Graph {
  const plan = planOf({
    work: {
      ...WAIT,
      deadlineMs: LIMIT_MS,
      kind: "activity",
      effect,
      result: { id: "string", fingerprint: "string" },
      outcomes: ["accepted"],
      edges: [{ outcome: "accepted", target: "done" }],
      artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
    },
  });
  const at = Date.now();
  const run = newRun(plan, { id, at });
  advance(run, at);
  return run;
}

test.each(["read", "keyed", "reconcile"] as const)(
  "recovery of fenced %s activities preserves the operation identity or requests reconciliation",
  async (policy) => {
    using dir = replayDirectory();
    const db = `${dir.path}/workflows.sqlite`;
    const run = activity("lost", policy);
    const [first] = run.effects;
    if (first === undefined) {
      throw new Error("missing intent");
    }
    {
      using store = new WorkflowStore(db);
      store.create(run);
      store.update(run.id, (saved) => {
        const original = fence(saved, first.id);
        if (policy === "keyed") {
          fail(saved, original, { at: Date.now(), reason: "lost receipt", isUncertain: true });
          const retry = saved.effects.at(-1);
          if (retry === undefined || retry.id === original.id) {
            throw new Error("no new attempt");
          }
          fence(saved, retry.id);
        }
      });
    }
    using store = new WorkflowStore(db);
    const coordinator = new Coordinator(store, dir.path);
    coordinator.tick();
    await Promise.all(coordinator.tasks);
    await coordinator.stop();
    const resumed = store.read(run.id);
    expect(resumed.effects.map((effect) => effect.fault)).not.toContainEqual(expect.any(String));
    const recovered = {
      status: "end",
      accepted: [{ output: { id: first.id, fingerprint: first.fingerprint } }],
    };
    const outcomes = {
      reconcile: {
        accepted: [],
        effects: [{ state: "uncertain" }],
        cases: [{ reason: "interrupted activity needs reconciliation" }],
      },
      read: recovered,
      keyed: recovered,
    };
    expect(resumed).toMatchObject(outcomes[policy]);
  },
);

test("activity stderr stays private by default and credential markers are withheld even on opt-in", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const code = 'console.error("missing credential configuration"); process.exitCode = 1;';
  const opted = activity("opted", "reconcile", code);
  const step = nodeOf(opted, "work");
  if (step.kind !== "activity") {
    throw new Error("missing activity");
  }
  const plan = planOf({ work: { ...step, diagnostic: "stderr" } });
  const at = Date.now();
  const run = newRun(plan, { id: "withheld", at });
  advance(run, at);
  store.create(run);
  store.create(activity("private", "reconcile", code));
  const coordinator = new Coordinator(store, dir.path);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  expect(store.read("private").effects[0]?.reason).toBe("invocation failed: 1");
  expect(store.read("withheld").effects[0]?.reason).toBe(
    "invocation failed: 1 (sensitive diagnostic withheld)",
  );
});

test("a cancelled call cannot publish during shutdown or be recovered into a later run", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const run = activity("cancel", "keyed");
  store.create(run);
  const coordinator = new Coordinator(store, dir.path);
  coordinator.tick();
  store.update(run.id, (live) => stopRun(live, { status: "cancelled" }));
  coordinator.tick();
  await coordinator.stop();
  store.create(activity("later", "read"));
  const replacement = new Coordinator(store, dir.path);
  replacement.tick();
  await Promise.all(replacement.tasks);
  await replacement.stop();
  expect(store.read(run.id).accepted).toEqual([]);
  expect(store.read(run.id).status).toBe("cancelled");
  expect(store.read("later").status).toBe("end");
});

test("concurrent calls beyond capacity make progress even when earlier calls need retries", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const coordinator = new Coordinator(store, dir.path);
  const count = 16;
  for (let index = 0; index < count; index += 1) {
    store.create(activity(`other-${index}`, "read", "process.exit(1);"));
  }
  store.create(activity("last", "read"));
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  expect(store.read("last").status).toBe("end");
  expect(store.list().some((row) => store.read(row.id).cases.length > 0)).toBe(true);
});
