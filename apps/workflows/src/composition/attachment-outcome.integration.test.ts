import { expect, test } from "bun:test";
import { type CheckObjective, compileReactions } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { childResult } from "../run/child-result.policy.ts";
import { launch } from "../run/program.service.ts";
import { returnChild } from "./attachment-continuation.ts";

const ROOT_MS = 60_000;
const CHILD_MS = 10_000;
const CLEANUP_MS = 1000;
const slots = ["first", "second"];

function build(name: string, objective: CheckObjective): ReturnType<typeof compileReactions> {
  return compileReactions(
    name,
    [
      { id: "open", when: "program.started", intent: objective.action },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "deny", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
}

const goal: CheckObjective = {
  action: "inspect",
  timeoutMs: CHILD_MS,
  endpoint: {
    template: { id: "tool", workspace: "isolated", cwd: "/tmp", adapter: "tool", argv: ["tool"] },
    actions: ["inspect"],
    catalog: { adapter: "tool", revision: "1" },
    cleanupMs: CLEANUP_MS,
  },
};

type Siblings = Parameters<typeof returnChild>[0] & { run: string; active: Link[] };

function siblings(store: WorkflowStore): Siblings {
  const child = verifiedPlan(build("child", goal));
  const plan = build("parent", {
    ...goal,
    timeoutMs: ROOT_MS,
    requires: slots.map((id) => ({ id, producer: id, generation: 1, after: [] })),
    extension: {
      maxDepth: 1,
      maxActions: 2,
      maxChildren: 2,
      maxProposals: 2,
      ports: slots.map((id) => ({ id, child: goal, reserveMs: CLEANUP_MS, actions: ["inspect"] })),
    },
  });
  const journal = reactions(store);
  const links = new Links(store);
  const rows = new Endpoints(store);
  const run = "parent";
  journal.admit(launch({ plan, input: "sample", run }, "test"), Date.now());
  const active = slots.map((port) => {
    const address = { id: run, port, trigger: port };
    links.apply({ ...address, action: "attach", revision: 0, child }, "host");
    return links.apply({ ...address, action: "trigger", epoch: 1 }, "host");
  });
  return { store, journal, links, rows, run, active };
}

for (const status of ["incomplete", "cancelled", "failure"] as const) {
  test(`a ${status} child leaves the other producer and parent live; late success is fenced`, () => {
    using store = new WorkflowStore(":memory:");
    const ctx = siblings(store);
    const {
      journal,
      links,
      run,
      active: [first, second],
    } = ctx;
    if (!(first && second)) {
      throw new Error("Missing child");
    }
    const success = { status: "success", value: { version: 2 }, reference: "verified" } as const;
    expect(returnChild(ctx, first, { status })).toBe(true);
    expect(returnChild(ctx, first, success)).toBe(false);
    expect(links.parent(second.child)?.state).toBe("running");
    expect(journal.read(run).cut.phase).toBe("waiting");
    expect(returnChild(ctx, second, success)).toBe(true);
    expect(new Links(store).parent(second.child)?.result).toEqual(success);
    const reduce = (): void => {
      journal.commit(run, journal.read(run).revision, { at: Date.now(), input: { kind: "reduce" } });
    };
    reduce();
    reduce();
    reduce();
    const { cut } = journal.read(run);
    expect(cut.phase).toBe("committed");
    expect(JSON.parse(cut.request?.payload ?? "{}").evidence).toMatchObject([
      { fact: { isPositive: false, result: { status } } },
      { fact: { isPositive: true, result: success } },
    ]);
  });
}

test("an explicit result survives settlement; a missing proof or incomplete stop cannot succeed", () => {
  using store = new WorkflowStore(":memory:");
  const { journal, run } = siblings(store);
  const closed = {
    ...journal.read(run).cut,
    phase: "closed",
    disposition: "success",
    returned: false,
  } as const;
  expect(childResult(closed)).toEqual({ status: "incomplete" });
  expect(childResult({ ...closed, proof: "receipt" })).toEqual({
    status: "success",
    reference: "receipt",
    value: false,
  });
  expect(childResult({ ...closed, disposition: "failure", terminalLabel: "incomplete" })).toEqual({
    status: "incomplete",
  });
});
