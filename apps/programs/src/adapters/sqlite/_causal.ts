import { expr } from "@seatd/program/expr";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { Binding } from "../../run/reactions.types.ts";
import { verifiedPlan } from "./_verified-plan.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const run = "paired";
const binding: Binding = { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 };
const effect = {
  subject: "string",
  split: "string",
  learning: "boolean",
  suite: "string",
  code: "string",
  servedCheckpoint: "string",
  applied: "string",
  proposed: "string",
  unassisted: "boolean",
  baselineClean: "boolean",
  completeContributors: "boolean",
} as const;
const endpoint = {
  template: { id: "writer", argv: ["writer"], cwd: "/tmp", workspace: "shared", adapter: "test" },
  actions: ["prepare", "finish", "inspect"],
  catalog: { adapter: "test", revision: "1" },
  cleanupMs: 1,
  signals: ["ready", "finished", "verified"].map((onEvent: string) => ({
    on: onEvent,
    issuer: "writer",
    suite: "pair",
    label: onEvent,
    translate: { ok: "pass", same: "pass", wrong: "fail" },
    values: { pass: 1, fail: 0 },
    credit: { via: "operation.decision", policy: "isolated@1", role: "author" } as const,
  })),
} as const;
const pair = { subject: "string", contributor: "string" } as const;
const contract = {
  scope: "pair",
  limit: 5,
  proof: "verified",
  effects: {
    prepare: { input: {}, outcomes: { ready: { ...effect, done: "boolean" } } },
    finish: { input: {}, outcomes: { finished: effect } },
    inspect: { input: pair, outcomes: { verified: { ...effect, ...pair } } },
  },
} as const;
const source = program({
  name: "paired",
  mode: "attended",
  initial: { first: "primary", second: "secondary", done: false },
  reducers: [reduce({ id: "progress", when: "ready" }, { done: "done" })],
  rules: [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("prepare", {})),
    on({ id: "edit", when: "ready" }, ({ request, choose }) =>
      choose("done", { yes: request("finish", {}), no: request("prepare", {}) }),
    ),
    on({ id: "compare", when: "finished" }, ({ request }) =>
      request("inspect", { subject: "first", contributor: "second" }),
    ),
    on({ id: "close", when: "verified" }, ({ match, request, stop }) =>
      match([
        {
          guard: expr.eq(expr.event("servedCheckpoint"), expr.lit("repeat")),
          intent: request("inspect", { subject: "first", contributor: "second" }),
        },
        { intent: stop("success") },
      ]),
    ),
  ],
});

interface Permissions {
  canDecision?: boolean;
  canEffect?: boolean;
  split?: string;
  canReport?: boolean;
  repeat?: { isFirst: boolean; code: string; split: string };
  actor?: string;
  suite?: string;
  served?: string;
}

function admitPair(store: WorkflowStore, permissions: Permissions): void {
  const draft = compileProgram(source, {
    action: "prepare",
    mode: "attended",
    timeoutMs: 100,
    contract,
    endpoint,
    policy: {
      rule: "edit",
      role: "author",
      visible: [],
      checkpoint: "original",
      mode: "model",
      limit: 2,
      overrides: [
        {
          fromChoice: 2,
          checkpoint: "replacement",
          mode: "human",
          learning: permissions.canDecision ?? true,
        },
      ],
    },
  });
  const plan = verifiedPlan(draft);
  const journal = new ReactionStore(store);
  journal.admit(
    {
      principal: "host",
      launchKey: run,
      binding,
      input: "document",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
}

export type { Permissions };
export { admitPair, binding, run };
