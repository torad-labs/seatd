import { expect, test } from "bun:test";
import { admitPair, binding, run } from "./_causal.ts";
import { consoleRead } from "./console.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const receiptSeq = 3;
const choiceSeq = 4;

test("receipt causes survive a choice without turning the previous request into a new effect", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const journal = new ReactionStore(store);
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at: 2, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Expected a dispatch");
  }
  const fields = {
    done: true,
    subject: "private-seed",
    split: "train",
    learning: true,
    code: "ok",
    suite: "pair",
    servedCheckpoint: "private-model",
    applied: "private-patch",
    proposed: "private-patch",
    unassisted: true,
    baselineClean: true,
    completeContributors: true,
  };
  const receipt = { request, application: request.operation, outcome: "ready", fields };
  journal.commit(run, 2, { at: receiptSeq, input: { kind: "receipt", receipt } });
  const menu = journal.commit(run, receiptSeq, { at: choiceSeq, input: { kind: "reduce" } })?.choice;
  if (!menu) {
    throw new Error("Expected an author choice");
  }
  const query = new URLSearchParams({ id: run });
  const choosing = consoleRead(store.db, query);
  expect(choosing.choice).toEqual({ decision: "edit", role: "author", policyMode: "model" });
  expect(choosing.action).toBeUndefined();
  const { decision, checkpoint, revision } = menu;
  journal.commit(run, revision, {
    at: revision + 1,
    input: {
      kind: "select",
      actor: "author",
      selection: { run, decision, revision, checkpoint, option: "yes" },
    },
  });
  const result = consoleRead(store.db, query);
  expect(result.events).toMatchObject([
    { kind: "select", receiptSeq, inputAction: "prepare", resultAction: "finish", action: "finish" },
    { kind: "reduce", receiptSeq, inputAction: "prepare" },
    { kind: "receipt", dispatch: 2, receiptSeq, inputAction: "prepare", outcome: "ready" },
    { kind: "dispatch", action: "prepare" },
    { kind: "reduce", resultAction: "prepare" },
  ]);
  expect(result.events).not.toContainEqual(expect.objectContaining({ seq: choiceSeq, action: "prepare" }));
  expect(JSON.stringify(result)).not.toContain("private-");
});
