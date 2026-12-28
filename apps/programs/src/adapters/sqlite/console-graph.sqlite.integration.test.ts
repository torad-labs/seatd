import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { admitPair, run } from "./_causal.ts";
import { consoleRead } from "./console.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

function inspectPlan(input: ProgramPlan): ReturnType<typeof consoleRead> {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  store.db.run("UPDATE reaction_runs SET admission=json_set(admission,'$.plan',json(?)) WHERE run=?", [
    JSON.stringify(input),
    run,
  ]);
  return consoleRead(store.db, new URLSearchParams({ id: run }));
}

const plan: ProgramPlan = {
  version: 2,
  name: "selection",
  subscriptions: {},
  objective: {
    action: "send",
    timeoutMs: 1,
    policy: {
      rule: "select",
      role: "operator",
      mode: "human",
      checkpoint: "internal",
      limit: 1,
      visible: [],
    },
  },
  bank: {
    select: {
      id: "select",
      when: "program.started",
      intent: {
        kind: "choose",
        port: "menu",
        context: [],
        options: {
          send: { kind: "request", action: "send", caller: true, reads: {} },
          finish: { kind: "stop", disposition: "success" },
        },
      },
    },
  },
};

test("menu projection distinguishes human policy and preserves caller ownership without policy details", () => {
  const result = inspectPlan(plan);
  expect(result.nodes).toMatchObject([
    {
      policyMode: "human",
      paths: [
        { kind: "request", action: "send", caller: true },
        { kind: "stop", action: "success" },
      ],
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("internal");
});

test("a menu that changes policy is not labelled human for the whole run", () => {
  const { policy } = plan.objective;
  if (!policy) {
    throw new Error("Expected a menu policy");
  }
  const overrides = [{ fromChoice: 1, mode: "model", checkpoint: "replacement" }] as const;
  const result = inspectPlan({ ...plan, objective: { ...plan.objective, policy: { ...policy, overrides } } });
  expect(JSON.stringify(result)).not.toContain("human");
});
