import { expect, test } from "bun:test";
import { type Fields, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import { storeDirectory } from "../adapters/sqlite/_tap.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Cut, Input } from "../run/reactions.types.ts";
import { admission, binding } from "./_inspection.ts";
import { measured } from "./batch-grade.ts";

function exercisePlan(): ProgramPlan {
  const path = Bun.fileURLToPath(new URL("../../../../packages/gym/src/_gym-consumer.ts", import.meta.url));
  const result = Bun.spawnSync([process.execPath, "--no-install", path], {
    stdin: new TextEncoder().encode(JSON.stringify({ batchGrade: true })),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) {
    throw new Error(result.stderr.toString());
  }
  return verifiedPlan(JSON.parse(result.stdout.toString()));
}

function execute(db: WorkflowStore, plan: ProgramPlan, run: string, reward: number): Cut {
  const journal = reactions(db);
  journal.admit(
    {
      ...admission,
      run,
      principal: "host",
      launchKey: run,
      objective: plan.objective,
      plan,
    },
    0,
  );
  function step(input: Input): Cut {
    const { revision } = journal.read(run);
    const cut = journal.commit(run, revision, { input, at: revision + 1 });
    if (!cut) {
      throw new Error("Concurrent grade transition");
    }
    return cut;
  }
  for (const outcome of ["report", "Verified"]) {
    step({ kind: "reduce" });
    const { request } = step({ kind: "dispatch", binding });
    if (!request) {
      throw new Error("Missing exercise request");
    }
    let fields: Fields = { answer: false };
    if (outcome === "Verified") {
      fields = { reward, evidence: run, cleaned: true, end: "terminated" };
    }
    step({ kind: "receipt", receipt: { request, application: request.operation, outcome, fields } });
  }
  step({ kind: "reduce" });
  return step({ kind: "settleCleanup", result: "proven" });
}

for (const [reward, status, wins, losses] of [
  [0, "insufficient", 0, 2],
  [1, "complete", 2, 0],
] as const) {
  test(`two examiner grades of ${reward} leave the success minimum ${status}`, () => {
    using dir = storeDirectory();
    using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    const plan = exercisePlan();
    const queue = new Batches(db);
    const id = "grades";
    const batch = verifyBatch(plan, {
      version: 1,
      capacity: 2,
      maxActions: 6,
      slots: ["first", "second"].map((key) => ({ id: key, subject: "sample" })),
      completion: { minimumSuccesses: 2, stopAfterSuccesses: 2 },
    });
    const work = queue.admit(id, plan, batch);
    queue.claim();
    for (const slot of work.slots) {
      const cut = execute(db, plan, slot.run, reward);
      expect(cut).toMatchObject({ disposition: "success", returned: { reward: 1 } });
      queue.finish(slot.run, { disposition: measured(cut, plan), isQuarantined: false });
    }
    const closed = queue.read(id);
    if (!closed) {
      throw new Error("Lost completed batch");
    }
    expect(summary(closed)).toMatchObject({
      status,
      counts: { graded: 2, success: wins, loss: losses, invalid: 0, replacements: 0 },
    });
  });
}
