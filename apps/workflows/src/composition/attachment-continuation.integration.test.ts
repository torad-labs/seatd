import { expect, test } from "bun:test";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  type ReactionPlan,
} from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import { launch } from "../run/program.service.ts";
import { type Request, replay } from "../run/reactions.policy.ts";
import { digest } from "../run/values.policy.ts";
import { claimChild, returnChild } from "./attachment-continuation.ts";

const ROOT_MS = 60_000;
const CHILD_MS = 10_000;
const RESERVE_MS = 1000;

function parent(): ReactionPlan {
  const endpoint = {
    template: { id: "tool", workspace: "isolated" as const, argv: ["tool"], adapter: "tool", cwd: "/tmp" },
    catalog: { adapter: "tool", revision: "1" },
    actions: ["inspect"],
    cleanupMs: RESERVE_MS,
  };
  const child = { action: "inspect", timeoutMs: CHILD_MS, endpoint };
  const objective: CheckObjective = {
    endpoint,
    timeoutMs: ROOT_MS,
    action: "inspect",
    contract: {
      scope: "sample",
      proof: "returned",
      limit: 2,
      effects: {
        inspect: { input: {}, outcomes: { proposed: { artifactId: "string" } } },
        work: {
          input: { artifactId: "string" },
          outcomes: { returned: { child: "string", result: "string" }, refused: { reason: "string" } },
        },
      },
    },
    extension: {
      maxChildren: 1,
      maxDepth: 1,
      maxActions: 1,
      maxProposals: 1,
      ports: [{ id: "work", child, actions: ["inspect"], reserveMs: RESERVE_MS }],
    },
  };
  return compileProgram(
    {
      name: "sample",
      initial: {},
      reducers: [],
      rules: [
        {
          id: "open",
          when: "program.started",
          requests: ["inspect"],
          intent: { kind: "request", action: "inspect", reads: {} },
        },
        {
          id: "child",
          when: "proposed",
          attaches: ["work"],
          intent: {
            kind: "attach",
            port: "work",
            payload: { artifactId: { op: "event", path: ["artifactId"] } },
          },
        },
        {
          id: "accept",
          when: "returned",
          stops: ["success"],
          intent: { kind: "stop", disposition: "success" },
        },
        { id: "deny", when: "refused", stops: ["failure"], intent: { kind: "stop", disposition: "failure" } },
      ],
    },
    objective,
  );
}

test("an unbound broker reference is refused on the parent journal, not forwarded or retriggered", () => {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = reactions(store);
  const links = new Links(store);
  const ctx = { store, rows, journal, links };
  const plan = verifiedPlan(parent());
  const run = "parent";
  const admission = launch({ plan, run, input: "sample" }, "worker");
  const at = Date.now();
  rows.save({ run, plan, key: "worker", started: at, subject: admission.input });
  journal.admit(admission, at);
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  journal.commit(run, journal.read(run).revision, {
    at,
    input: { kind: "dispatch", binding: admission.binding },
  });
  const first = journal.read(run).cut.request;
  if (!first) {
    throw new Error("Missing inspection");
  }
  journal.commit(run, journal.read(run).revision, {
    at,
    input: {
      kind: "receipt",
      receipt: {
        request: first,
        application: "inspection",
        outcome: "proposed",
        fields: { artifactId: "another-run" },
      },
    },
  });
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  const { request } = journal.read(run).cut;
  if (!request?.attachment) {
    throw new Error("Missing child request");
  }
  expect(claimChild(ctx, request)).toBeUndefined();
  expect(journal.read(run).cut.receipt).toMatchObject({
    outcome: "refused",
    fields: { reason: expect.stringContaining("committed proposal") },
  });
  journal.commit(run, journal.read(run).revision, { at: Date.now(), input: { kind: "reduce" } });
  const settled = journal.history(run);
  expect(replay(settled).disposition).toBe("failure");
  expect(claimChild(ctx, request)).toBeUndefined();
  expect(journal.history(run)).toEqual(settled);
  expect(links.list(run)).toEqual([]);
});

function childPlan(objective: CheckObjective): ReactionPlan {
  return compileReactions(
    "unit",
    [
      { id: "open", when: "program.started", intent: "inspect" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "deny", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
}

function registerProposal(rows: Endpoints, first: Request, proposal: ReactionPlan, at: number): string {
  const { run } = first;
  const operation = digest([run, first.operation]);
  const binding = {
    run,
    operationId: operation,
    launchKey: "author",
    epoch: 1,
    action: first.action,
    realm: "author",
    deadlineMs: at + CHILD_MS,
  };
  rows.broker.registerGrant(binding);
  rows.broker.claimBound(binding);
  const artifact = rows.broker.completeBound(binding, {
    kind: "json",
    content: JSON.stringify({ operation, proposal }),
  });
  rows.broker.revokeGrant(binding.launchKey);
  return artifact.id;
}

function issue(store: WorkflowStore): {
  ctx: Parameters<typeof claimChild>[0];
  run: string;
  link: Link;
  repeated: Link | undefined;
} {
  const rows = new Endpoints(store);
  const journal = reactions(store);
  const links = new Links(store);
  const ctx = { store, rows, journal, links };
  const plan = verifiedPlan(parent());
  const run = "issue";
  const admission = launch({ plan, run, input: "record" }, "worker");
  const at = Date.now();
  rows.save({ run, plan, key: "worker", started: at, subject: "record" });
  journal.admit(admission, at);
  journal.commit(run, 0, { at, input: { kind: "reduce" } });
  journal.commit(run, 1, { at, input: { kind: "dispatch", binding: admission.binding } });
  const first = journal.read(run).cut.request;
  const objective = plan.objective.extension?.ports[0]?.child;
  if (!(first && objective)) {
    throw new Error("Missing source grant");
  }
  const proposal = childPlan(objective);
  const artifactId = registerProposal(rows, first, proposal, at);
  journal.commit(run, 2, {
    at,
    input: {
      kind: "receipt",
      receipt: {
        request: first,
        application: "record",
        outcome: "proposed",
        fields: { artifactId },
      },
    },
  });
  journal.commit(run, journal.read(run).revision, { at, input: { kind: "reduce" } });
  const { request } = journal.read(run).cut;
  if (!request?.attachment) {
    throw new Error("No attachment");
  }
  const link = claimChild(ctx, request);
  if (!link) {
    throw new Error("No registered child");
  }
  const repeated = claimChild(ctx, request);
  rows.save({
    run: link.child,
    plan: proposal,
    key: "runner",
    started: at,
    subject: "record",
    settled: true,
  });
  return { ctx, run, link, repeated };
}

function expectedReturn(
  status: ChildResult["status"],
  child: string,
): {
  fields: Record<string, string>;
  disposition: "success" | "failure";
  outcome: "returned" | "refused";
} {
  if (status === "success") {
    return { fields: { child, result: "checked" }, disposition: "success", outcome: "returned" };
  }
  return { fields: { reason: status }, disposition: "failure", outcome: "refused" };
}

for (const status of ["failure", "incomplete", "cancelled", "success"] as const) {
  test(`the issuing cut receives a typed ${status} return only once`, () => {
    using store = new WorkflowStore(":memory:");
    const { ctx, run, link, repeated } = issue(store);
    expect(repeated).toEqual(link);
    const { journal } = ctx;
    const value = "checked";
    const result = { status, ...(status === "success" && { reference: "proof", value }) };
    expect(returnChild(ctx, link, result)).toBe(true);
    expect(returnChild(ctx, link, { status: "success", reference: "late", value: "wrong" })).toBe(false);
    const { cut, revision } = journal.read(run);
    expect(cut.receipt?.attachment?.status).toBe(status);
    const expected = expectedReturn(status, link.child);
    expect(cut.receipt?.outcome).toBe(expected.outcome);
    expect(cut.receipt?.fields).toEqual(expected.fields);
    journal.commit(run, revision, { at: Date.now(), input: { kind: "reduce" } });
    expect(replay(journal.history(run)).disposition).toBe(expected.disposition);
  });
}
