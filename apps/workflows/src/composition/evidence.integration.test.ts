import { expect, test } from "bun:test";
import { compileReactions, type EvidencePort } from "@seatd/workflow/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { type Admission, replay } from "../run/reactions.policy.ts";
import { admission, binding, objective, rules, run } from "./_inspection.ts";

const requires: EvidencePort[] = [
  { id: "first", producer: "reader", generation: 1, after: [] },
  { id: "second", producer: "reader", generation: 1, after: ["first"] },
  { id: "third", producer: "other", generation: 1, after: ["second"] },
];

function program(ports: readonly EvidencePort[]): Admission {
  const goal = { ...objective, requires: ports };
  return { ...admission, objective: goal, plan: compileReactions("inspection", rules, { objective: goal }) };
}

function observation(
  id: string,
  isPositive: boolean,
): { at: number; input: { kind: "observe"; fact: Observation } } {
  let producer = "reader";
  if (id === "third") {
    producer = "other";
  }
  return {
    at: 2,
    input: {
      kind: "observe",
      fact: { id, isPositive, producer, generation: 1, version: 1, subject: "sample", reference: id },
    },
  };
}

test("a closed wait has no witness; an independent alternative breaks the cycle", () => {
  const left = { id: "a", producer: "feed", generation: 1, after: ["b"] };
  const right = { id: "b", producer: "feed", generation: 1, after: [], anyOf: ["a"] };
  expect(() => program([left, right])).toThrow("Closed evidence wait");
  expect(program([left, { ...right, anyOf: ["a", "first"] }, ...requires]).plan.version).toBe(2);
});

test("capture ahead of the predecessor, reopen and release one request after exact coverage", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/observations.sqlite`;
  {
    using db = new WorkflowStore(path);
    const journal = reactions(db);
    journal.admit(program(requires), 1);
    journal.capture(run, observation("third", true));
    journal.capture(run, observation("second", false));
    expect(() => journal.commit(run, 2, { input: { kind: "reduce" }, at: 2 })).toThrow("No ready");
    journal.capture(run, observation("first", true));
    journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
  }
  using db = new WorkflowStore(path);
  const journal = reactions(db);
  for (const id of ["second", "third"]) {
    journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
    expect(journal.read(run).cut.frontier?.consumed.at(-1)?.fact.id).toBe(id);
  }
  const { revision, cut } = journal.read(run);
  expect(cut.frontier?.consumed.map((c) => c.fact.isPositive)).toEqual([true, false, true]);
  expect(cut.request).toBeUndefined();
  journal.commit(run, revision, { input: { kind: "reduce" }, at: 2 });
  const { fact } = observation("third", true).input;
  journal.capture(run, {
    at: 2,
    input: {
      kind: "observe",
      fact: {
        reference: fact.reference,
        id: fact.id,
        isPositive: fact.isPositive,
        generation: fact.generation,
        producer: fact.producer,
        subject: fact.subject,
        version: fact.version,
      },
    },
  });
  expect(journal.read(run).revision).toBe(revision + 1);
  expect(() => journal.capture(run, observation("third", false))).toThrow("Conflicting");
  const claimed = journal.commit(run, revision + 1, { input: { kind: "dispatch", binding }, at: 2 });
  if (!claimed?.request) {
    throw new Error("missing request");
  }
  journal.commit(run, journal.read(run).revision, {
    input: {
      kind: "receipt",
      receipt: { request: claimed.request, application: "one", outcome: "check.passed" },
    },
    at: 2,
  });
  journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
  expect(replay(journal.history(run)).disposition).toBe("success");
});

test("foreign evidence does not move the cursor, and a gap expires without a request", () => {
  using db = new WorkflowStore(":memory:");
  const journal = reactions(db);
  journal.admit(program(requires), 1);
  const record = observation("first", true);
  expect(() =>
    journal.capture(run, {
      at: 2,
      input: { kind: "observe", fact: { ...record.input.fact, generation: 2 } },
    }),
  ).toThrow("Unmatched");
  journal.capture(run, observation("second", false));
  journal.commit(run, 1, { input: { kind: "expire" }, at: 101 });
  journal.commit(run, 2, { input: { kind: "reduce" }, at: 101 });
  const final = replay(journal.history(run));
  expect(final.request).toBeUndefined();
  expect(final.disposition).toBe("expired");
});
