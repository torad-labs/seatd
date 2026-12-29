import { expect, test } from "bun:test";
import { compileReactions, type EvidencePort } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { admission, objective, rules, run } from "../composition/_inspection.ts";
import { replayProgram } from "./_replay-program.ts";
import type { Input } from "./reactions.types.ts";

function port(id: string, after: string[] = []): EvidencePort {
  return { id, producer: id, generation: 1, after };
}

function arrive(db: WorkflowStore, id: string): void {
  const fact = {
    id,
    producer: id,
    generation: 1,
    subject: admission.input,
    version: 1,
    reference: id,
    isPositive: true,
  };
  new ReactionStore(db).capture(run, { input: { kind: "observe", fact }, at: 1 });
}

function step(db: WorkflowStore, input: Input): void {
  const journal = new ReactionStore(db);
  const { revision } = journal.read(run);
  journal.commit(run, revision, { input, at: 2 });
}

function rootless(): void {
  using db = new WorkflowStore(":memory:");
  const requires = [{ ...port("a"), anyOf: ["b", "c"] }, port("b", ["a"]), port("c"), port("d")];
  const goal = { ...objective, requires };
  const plan = compileReactions("cycle", rules, { objective: goal });
  const journal = new ReactionStore(db);
  journal.admit({ ...admission, objective: goal, plan }, 0);
  arrive(db, "d");
  step(db, { kind: "reduce" });
  if (journal.read(run).cut.phase !== "waiting") {
    throw new Error("A disconnected join has no winner");
  }
  arrive(db, "c");
  step(db, { kind: "reduce" });
  arrive(db, "b");
  step(db, { kind: "reduce" });
  if (journal.read(run).cut.phase !== "pending") {
    throw new Error("Alternate winner did not break the cycle");
  }
}

for (const winner of ["primary", "first", "second"]) {
  test(`evidence from ${winner} unlocks the join without inventing receipts for absent siblings`, async () => {
    if (winner === "primary") {
      rootless();
    }
    using dir = replayDirectory();
    const path = `${dir.path}/work.sqlite`;
    const requires = [
      port("first"),
      port("second"),
      port("gate"),
      { ...port("primary", ["gate"]), anyOf: ["first", "second"] },
      port("finish", ["primary"]),
    ];
    const goal = { ...objective, requires };
    const plan = compileReactions("join", rules, { objective: goal });
    {
      using db = new WorkflowStore(path);
      new ReactionStore(db).admit({ ...admission, objective: goal, plan }, 0);
      arrive(db, "finish");
      arrive(db, winner);
      arrive(db, winner);
      arrive(db, "gate");
      step(db, { kind: "reduce" });
      expect(new ReactionStore(db).read(run).cut.phase).toBe("waiting");
    }
    using db = new WorkflowStore(path);
    step(db, { kind: "reduce" });
    expect(new ReactionStore(db).read(run).cut.phase).toBe("waiting");
    step(db, { kind: "reduce" });
    const { cut } = new ReactionStore(db).read(run);
    expect(cut.phase).toBe("pending");
    expect(cut.frontier?.consumed.map(({ fact }) => fact.id).sort()).toEqual(
      [winner, "gate", "finish"].sort(),
    );
    step(db, { kind: "reduce" });
    const journal = new ReactionStore(db);
    expect(journal.read(run).cut.request?.action).toBe("inspect");
    step(db, { kind: "dispatch", binding: admission.binding });
    const { request } = journal.read(run).cut;
    if (!request) {
      throw new Error("Missing inspection request");
    }
    step(db, { kind: "receipt", receipt: { request, application: winner, outcome: "check.passed" } });
    step(db, { kind: "reduce" });
    const closed = journal.read(run).cut;
    expect(closed.disposition).toBe("success");
    expect(await replayProgram(journal.history(run))).toEqual(closed);
  });
}
