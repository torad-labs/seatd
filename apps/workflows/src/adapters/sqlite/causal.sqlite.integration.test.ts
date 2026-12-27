import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type Fields } from "@seatd/program/reactions";
import { replay } from "../../run/reactions.policy.ts";
import type { Binding, Cut, Input } from "../../run/reactions.types.ts";
import { withTapStore } from "./_tap.ts";
import { verifiedPlan } from "./_verified-plan.ts";
import { Choices } from "./choices.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const run = "paired";
const reportAndClose = 2;
const binding: Binding = { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 };
const effect = {
  subject: "string",
  split: "string",
  learning: "boolean",
  suite: "string",
  code: "string",
  servedCheckpoint: "string",
  applied: "string", proposed: "string", unassisted: "boolean", baselineClean: "boolean", completeContributors: "boolean",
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
    translate: { ok: "pass" },
    values: { pass: 1 },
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
    on({ id: "close", when: "verified" }, ({ stop }) => stop("success")),
  ],
});

interface Permissions {
  canDecision?: boolean;
  canEffect?: boolean;
  split?: string;
  canReport?: boolean;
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
  const journal = reactions(store);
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

function advancePair(store: WorkflowStore): (input: Input) => Cut {
  const journal = reactions(store);
  return (input: Input): Cut => {
    const { revision } = journal.read(run);
    const cut = journal.commit(run, revision, { input, at: revision + 1 });
    if (!cut) {
      throw new Error("Lost journal revision");
    }
    return cut;
  };
}

function reporter(step: (input: Input) => Cut): (outcome: string, fields: Fields) => void {
  return (outcome: string, fields: Fields): void => {
    const { request } = step({ kind: "dispatch", binding });
    if (!request) {
      throw new Error("Missing paired request");
    }
    const evidence = { code: "ok", suite: "pair", servedCheckpoint: "later", applied: "patch", proposed: "patch", unassisted: true, baselineClean: true, completeContributors: true, ...fields };
    const receipt = { request, application: request.operation, outcome, fields: evidence };
    step({ kind: "receipt", receipt });
  };
}

function commitPair(store: WorkflowStore, permissions: Permissions): string[] {
  admitPair(store, permissions);
  const step = advancePair(store);
  const report = reporter(step);
  const checkpoints: string[] = [];
  function answer(checkpoint: string, option: string, actor: string): void {
    const { choice } = step({ kind: "reduce" });
    if (!choice) {
      throw new Error("Missing author decision");
    }
    checkpoints.push(choice.checkpoint);
    step({
      kind: "select",
      actor,
      selection: { run, decision: "edit", revision: choice.revision, checkpoint, option },
      ...(permissions.served !== "" && { servedCheckpoint: permissions.served ?? checkpoint }),
    });
  }
  step({ kind: "reduce" });
  report("ready", { done: false, subject: "seed", split: "train", learning: true });
  answer("original", "no", permissions.actor ?? "author");
  report("ready", {
    done: true,
    subject: "primary",
    split: "training",
    learning: true,
    suite: permissions.suite ?? "pair",
    servedCheckpoint: "forged",
  });
  answer("replacement", "yes", "author");
  report("finished", {
    subject: "secondary",
    split: permissions.split ?? "train",
    learning: permissions.canEffect ?? true,
  });
  step({ kind: "reduce" });
  report("verified", {
    subject: "primary",
    contributor: "secondary",
    split: "train",
    learning: permissions.canReport ?? true,
    code: "ok",
  });
  step({ kind: "reduce" });
  return checkpoints;
}

interface Reports {
  earlier: unknown;
  page: unknown;
  repeated: unknown;
  cut: Cut;
  replayed: Cut;
}

function lastReport(store: WorkflowStore): Reports {
  const journal = reactions(store);
  const replayed = replay(journal.history(run));
  const taps = new Taps(store);
  taps.activate(run);
  const { cut, revision } = journal.read(run);
  const after = revision - reportAndClose;
  const query = { action: "deltas", id: run, subscriber: "binding-writer", revision: 1, after, limit: 1 };
  const earlier = taps.submit({ ...query, after: 0, limit: after }, "host");
  const page = taps.submit(query, "host");
  return { earlier, page, repeated: taps.submit(query, "host"), cut, replayed };
}

test("a late report after a policy change and restart retains both original choices", () => {
  withTapStore((path) => {
    {
      using store = new WorkflowStore(path);
      expect(commitPair(store, {})).toEqual(["original", "replacement"]);
    }
    using store = new WorkflowStore(path);
    const { earlier, page, repeated, cut, replayed } = lastReport(store);
    expect(repeated).toEqual(page);
    expect(replayed).toEqual(cut);
    expect(earlier).toMatchObject({
      deltas: expect.arrayContaining([
        expect.objectContaining({
          causality: [expect.objectContaining({ actor: "author", mode: "model", checkpoint: "original" })],
        }),
      ]),
    });
    expect(page).toMatchObject({
      deltas: [
        {
          fields: { subject: "primary", code: "ok" },
          causality: [
            { path: "subject", mode: "model", actor: "author", role: "author", checkpoint: "original" },
            {
              path: "contributor",
              mode: "human",
              actor: "author",
              role: "author",
              checkpoint: "replacement",
            },
          ],
        },
      ],
    });
  });
});

test("an override by the host is not promoted to the serving role", () => {
  withTapStore((path) => {
    using store = new WorkflowStore(path);
    expect(commitPair(store, { actor: "host" })).toEqual(["original", "replacement"]);
    const { page, repeated, cut, replayed } = lastReport(store);
    expect(repeated).toEqual(page);
    expect(replayed).toEqual(cut);
    expect(page).toMatchObject({
      deltas: [{ causality: [{ actor: "host", mode: "unverified", checkpoint: "" }, { actor: "author" }] }],
    });
  });
});

for (const permissions of [{ served: "mismatched" }, { served: "" }]) {
  test(`a later verdict cannot certify an applied choice with ${JSON.stringify(permissions)}`, () => {
    using store = new WorkflowStore(":memory:");
    expect(commitPair(store, permissions)).toEqual(["original", "replacement"]);
    const { page, repeated } = lastReport(store);
    expect(repeated).toEqual(page);
    expect(page).toMatchObject({
      deltas: [
        {
          fields: { code: "ok" },
          causality: [{ mode: "unverified", checkpoint: "" }, { mode: "human" }],
        },
      ],
    });
    expect(JSON.stringify(page)).not.toContain("forged");
  });
}

const restricted = /causality|primary|secondary|exam|served|replacement|code/u;
for (const [restriction, permissions] of [
  ["restricted-effect", { split: "exam" }],
  ["restricted-effect", { canEffect: false }],
  ["restricted-decision", { canDecision: false }],
  ["restricted-report", { canReport: false }],
] as const) {
  test(`a blocked pair exposes only ${restriction} for ${JSON.stringify(permissions)}`, () => {
    withTapStore((path) => {
      using store = new WorkflowStore(path);
      expect(commitPair(store, permissions)).toEqual(["original", "replacement"]);
      const { page, repeated, cut, replayed } = lastReport(store);
      expect(repeated).toEqual(page);
      expect(replayed).toEqual(cut);
      expect(page).toMatchObject({ deltas: [{ fields: { "input.kind": "restricted" }, restriction }] });
      expect(JSON.stringify(page)).not.toMatch(restricted);
    });
  });
}

test("only the policy role may attest the served checkpoint for its exact outstanding menu", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const step = advancePair(store);
  step({ kind: "reduce" });
  reporter(step)("ready", { done: false, subject: "seed", split: "train", learning: true });
  const { choice } = step({ kind: "reduce" });
  if (!choice) {
    throw new Error("Expected a menu");
  }
  const choices = new Choices(store);
  const selection = { run, decision: choice.decision, revision: choice.revision, checkpoint: choice.checkpoint, option: "no" };
  const message = { id: run, action: "select", selection, servedCheckpoint: "original" };
  expect(() => choices.submit(message, "host")).toThrow();
  expect(() => choices.submit(message, "other")).toThrow();
  expect(() => choices.submit({ ...message, servedCheckpoint: "replacement" }, "author")).toThrow();
  const first = choices.submit(message, "author");
  expect(first.reply).toEqual({ accepted: true, revision: choice.revision });
  expect(choices.submit(message, "author").reply).toEqual(first.reply);
  expect(() => choices.submit({ id: run, action: "select", selection }, "author")).toThrow("Conflicting");
  expect(reactions(store).history(run).entries.at(-1)?.input).toMatchObject({
    kind: "select", actor: "author", servedCheckpoint: "original",
  });
});
