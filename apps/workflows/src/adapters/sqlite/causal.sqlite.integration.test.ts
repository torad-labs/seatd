import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type Fields } from "@seatd/program/reactions";
import { replay } from "../../run/reactions.policy.ts";
import type { Binding, Cut, Input } from "../../run/reactions.types.ts";
import { withTapStore } from "./_tap.ts";
import { verifiedPlan } from "./_verified-plan.ts";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const run = "paired";
const binding: Binding = { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 };
const effect = { subject: "string", split: "string", learning: "boolean" } as const;
const pair = { subject: "string", contributor: "string" } as const;
const contract = {
  scope: "pair",
  limit: 5,
  proof: "verified",
  effects: {
    prepare: { input: {}, outcomes: { ready: { ...effect, done: "boolean" } } },
    finish: { input: {}, outcomes: { finished: effect } },
    inspect: { input: pair, outcomes: { verified: { ...effect, ...pair, code: "string" } } },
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
}

function admitPair(store: WorkflowStore, permissions: Permissions): void {
  const draft = compileProgram(source, {
    action: "prepare",
    mode: "attended",
    timeoutMs: 100,
    contract,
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

function commitPair(store: WorkflowStore, permissions: Permissions): string[] {
  admitPair(store, permissions);
  const step = advancePair(store);
  const checkpoints: string[] = [];
  function report(outcome: string, fields: Fields): void {
    const { request } = step({ kind: "dispatch", binding });
    if (!request) {
      throw new Error("Missing paired request");
    }
    step({ kind: "receipt", receipt: { request, application: request.operation, outcome, fields } });
  }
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
      servedCheckpoint: "served",
    });
  }
  step({ kind: "reduce" });
  report("ready", { done: false, subject: "seed", split: "train", learning: true });
  answer("original", "no", permissions.actor ?? "author");
  report("ready", { done: true, subject: "primary", split: "training", learning: true });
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

function lastReport(store: WorkflowStore): { page: unknown; repeated: unknown; cut: Cut; replayed: Cut } {
  const journal = reactions(store);
  const replayed = replay(journal.history(run));
  const taps = new Taps(store);
  const profile = {
    id: "reports",
    revision: 1,
    reader: "observer",
    retention: 2,
    fields: ["input.kind", "operation.decision", "subject", "code", "receipt.fields.contributor"],
  };
  taps.submit({ action: "subscribe", id: run, profile }, "host");
  const query = { action: "deltas", id: run, subscriber: profile.id, revision: 1, after: 0, limit: 1 };
  const page = taps.submit(query, "observer");
  return { page, repeated: taps.submit(query, "observer"), cut: journal.read(run).cut, replayed };
}

test("a late report after a policy change and restart retains both original choices", () => {
  withTapStore((path) => {
    {
      using store = new WorkflowStore(path);
      expect(commitPair(store, {})).toEqual(["original", "replacement"]);
    }
    using store = new WorkflowStore(path);
    const { page, repeated, cut, replayed } = lastReport(store);
    expect(repeated).toEqual(page);
    expect(replayed).toEqual(cut);
    expect(page).toMatchObject({
      deltas: [
        {
          fields: { subject: "primary", code: "ok" },
          causality: [
            { path: "subject", mode: "model", actor: "author", role: "author", checkpoint: "served" },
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
      deltas: [{ causality: [{ actor: "host", checkpoint: "original" }, { actor: "author" }] }],
    });
  });
});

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
