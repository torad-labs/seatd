import { expect, test } from "bun:test";
import type { Fields } from "@seatd/program/reactions";
import { replay } from "../../run/reactions.policy.ts";
import type { Cut, Input } from "../../run/reactions.types.ts";
import { admitPair, binding, type Permissions, run } from "./_causal.ts";
import { withTapStore } from "./_tap.ts";
import { Choices } from "./choices.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const reportAndClose = 2;

function advancePair(store: WorkflowStore): (input: Input) => Cut {
  const journal = new ReactionStore(store);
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
    const evidence = {
      code: "ok",
      suite: "pair",
      servedCheckpoint: "later",
      applied: "patch",
      proposed: "patch",
      unassisted: true,
      baselineClean: true,
      completeContributors: true,
      ...fields,
    };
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
  const pair = { subject: "primary", contributor: "secondary", split: "train", learning: true, code: "ok" };
  const { repeat } = permissions;
  if (repeat) {
    const denied = { ...pair, learning: false, split: repeat.split, code: repeat.code };
    const ordered = [pair, denied];
    if (repeat.isFirst) {
      ordered.reverse();
    }
    report("verified", { ...ordered[0], servedCheckpoint: "repeat" });
    step({ kind: "reduce" });
    report("verified", { ...ordered[1] });
  } else {
    report("verified", { ...pair, learning: permissions.canReport ?? true });
  }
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
  const journal = new ReactionStore(store);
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
  const selection = {
    run,
    decision: choice.decision,
    revision: choice.revision,
    checkpoint: choice.checkpoint,
    option: "no",
  };
  const message = { id: run, action: "select", selection, servedCheckpoint: "original" };
  expect(() => choices.submit(message, "host")).toThrow();
  expect(() => choices.submit(message, "other")).toThrow();
  expect(() => choices.submit({ ...message, servedCheckpoint: "replacement" }, "author")).toThrow();
  const first = choices.submit(message, "author");
  expect(first.reply).toEqual({ accepted: true, revision: choice.revision });
  expect(choices.submit(message, "author").reply).toEqual(first.reply);
  expect(() => choices.submit({ id: run, action: "select", selection }, "author")).toThrow("Conflicting");
  expect(new ReactionStore(store).history(run).entries.at(-1)?.input).toMatchObject({
    kind: "select",
    actor: "author",
    servedCheckpoint: "original",
  });
});

for (const first of [false, true]) {
  for (const [code, split, conflict] of [
    ["wrong", "train", true],
    ["same", "train", false],
    ["wrong", "exam", false],
  ] as const) {
    test(`practice verdict comparison after reopen: ${code} / ${split}, denied first=${first}`, () => {
      withTapStore((path) => {
        {
          using store = new WorkflowStore(path);
          commitPair(store, { repeat: { isFirst: first, code, split } });
        }
        using reopened = new WorkflowStore(path);
        const { page, repeated } = lastReport(reopened);
        expect(page).toEqual(repeated);
        expect(JSON.stringify(page)).not.toContain(code);
        expect(JSON.stringify(page).includes("affectedLabels")).toBe(conflict);
        let expected: {
          deltas?: { affectedLabels: string[]; fields: { subject: string; event: string } }[];
        } = {};
        if (conflict) {
          expected = {
            deltas: [{ affectedLabels: ["verified"], fields: { subject: "primary", event: "verified" } }],
          };
        }
        expect(page).toMatchObject(expected);
      });
    });
  }
}
