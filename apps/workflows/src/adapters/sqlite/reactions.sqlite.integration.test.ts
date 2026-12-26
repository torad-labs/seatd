import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { compileReactions, type Subscription, verifyReactions } from "@seatd/workflow/reactions";
import { type Admission, type Receipt, type Request, replay } from "../../run/reactions.policy.ts";
import { type Checker, progress } from "../../run/reactions.service.ts";
import { replayDirectory } from "../host-files/workflow-files.adapter.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const rules: Subscription[] = [
  { id: "open", when: "program.started", intent: "inspect" },
  { id: "accept", when: "check.passed", intent: "success" },
  { id: "reject", when: "check.failed", intent: "failure" },
  { id: "resolve", when: "check.unknown", intent: "uncertain" },
  { id: "timeout", when: "check.expired", intent: "expired" },
];
const objective = { action: "inspect", timeoutMs: 100 };
const plan = compileReactions("inspection", rules, { objective });
const run = "batch";
const binding: Admission["binding"] = {
  launch: "worker",
  child: "process",
  generation: 3,
  realm: { run, id: "local", revision: 2 },
};
const admission: Admission = {
  principal: "owner",
  launchKey: "job",
  binding,
  input: "sample",
  version: 1,
  plan,
  objective,
};

function applications(path: string): number {
  using db = new Database(path, { readonly: true });
  return db.query<{ total: number }, []>("SELECT total FROM counter").get()?.total ?? 0;
}

/** The counter is the mutation, independent of the evidence available through lookup. */
function receiver(path: string, shouldLoseProof: boolean): Checker {
  function lookup(request: Request): Receipt | undefined {
    using db = new Database(path);
    const row = db
      .query<{ receipt: string }, [string, string]>("SELECT receipt FROM proofs WHERE run=? AND operation=?")
      .get(request.run, request.operation);
    if (!row) {
      return;
    }
    const receipt: Receipt = JSON.parse(row.receipt);
    if (JSON.stringify(receipt.request) !== JSON.stringify(request)) {
      throw new Error("Mutation key reused with changed request");
    }
    return receipt;
  }

  return {
    current: () => binding,
    lookup: (request: Request) => Promise.resolve(lookup(request)),
    send(request: Request): Promise<Receipt> {
      using db = new Database(path);
      db.run(`CREATE TABLE IF NOT EXISTS counter(total INTEGER);
        CREATE TABLE IF NOT EXISTS proofs(run TEXT, operation TEXT, receipt TEXT, PRIMARY KEY(run,operation));`);
      db.transaction(() => {
        if (lookup(request)) {
          return;
        }
        db.run("INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter)");
        db.run("UPDATE counter SET total=total+1");
        if (!shouldLoseProof) {
          const receipt: Receipt = { request, application: "inspection-1", outcome: "check.passed" };
          db.run("INSERT INTO proofs VALUES (?,?,?)", [
            request.run,
            request.operation,
            JSON.stringify(receipt),
          ]);
        }
      }).immediate();
      return Promise.reject(new Error("connection lost"));
    },
  };
}

test("admission verifies the independent outcome family even if a rule and its subscription disappear", () => {
  expect(compileReactions("inspection", rules.toReversed(), { objective })).toEqual(plan);
  const reduced = {
    ...plan,
    bank: Object.fromEntries(Object.entries(plan.bank).filter(([key]) => key !== "check.failed")),
    subscriptions: Object.fromEntries(
      Object.entries(plan.subscriptions).filter(([key]) => key !== "check.failed"),
    ),
  };
  expect(() => verifyReactions(reduced, objective)).toThrow("check.failed");
  expect(() => compileReactions("inspection", [...rules, ...rules], { objective })).toThrow("duplicate");
  expect(() => verifyReactions(plan, { ...objective, timeoutMs: 200 })).toThrow("objective");
});

test("duplicate admission and a stale proposal cannot debit the budget twice", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  const checker = receiver(`${dir.path}/other.sqlite`, false);
  using store = new WorkflowStore(path);
  const journal = reactions(store);
  journal.admit(admission, 1);
  journal.admit(admission, 2);
  expect(() => journal.admit({ ...admission, input: "changed" }, 2)).toThrow("Conflicting");
  expect(journal.unfinished()).toEqual([run]);
  await progress(journal, run, { checker, now: () => 2 });
  expect(journal.commit(run, 0, { input: { kind: "reduce" }, at: 3 })).toBeUndefined();
  expect(journal.read(run).cut).toMatchObject({
    phase: "committed",
    remaining: 0,
    state: { subject: "sample" },
  });
});
for (const [shouldLoseProof, expected] of [
  [false, "success"],
  [true, "uncertain"],
] as const) {
  test(`lost reply across separate databases: ${expected}`, async () => {
    using dir = replayDirectory();
    const path = `${dir.path}/workflows.sqlite`;
    const remote = `${dir.path}/checker.sqlite`;
    const now = (): number => 10;
    {
      using store = new WorkflowStore(path);
      const journal = reactions(store);
      journal.admit(admission, 1);
      await progress(journal, run, { checker: receiver(remote, shouldLoseProof), now });
    }
    {
      using store = new WorkflowStore(path);
      const journal = reactions(store);
      await expect(
        progress(journal, run, { checker: receiver(remote, shouldLoseProof), now }),
      ).rejects.toThrow("connection lost");
      expect(applications(remote)).toBe(1);
    }
    {
      using store = new WorkflowStore(path);
      const journal = reactions(store);
      const checker = receiver(remote, shouldLoseProof);
      await progress(journal, run, { checker, now });
      expect(journal.read(run).cut.phase).toBe("answered");
    }
    {
      using store = new WorkflowStore(path);
      const journal = reactions(store);
      await progress(journal, run, { checker: receiver(remote, shouldLoseProof), now });
      const { cut, revision } = journal.read(run);
      expect(cut.disposition).toBe(expected);
      if (cut.receipt) {
        journal.commit(run, revision, { input: { kind: "receipt", receipt: cut.receipt }, at: 15 });
      }
      expect(journal.read(run).revision).toBe(revision);
      expect(journal.unfinished()).toEqual([]);
      const history = journal.history(run);
      expect(replay(history)).toEqual(cut);
      expect(() => replay({ ...history, entries: history.entries.slice(0, -1) })).toThrow("Incomplete");
      expect(() => replay({ ...history, admission: { ...admission, input: "changed" } })).toThrow("Diverged");
      expect(applications(remote)).toBe(1);
    }
  });
}

test("an old generation cannot claim the request, and an unsent request expires", () => {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  journal.admit(admission, 1);
  journal.commit(run, 0, { input: { kind: "reduce" }, at: 2 });
  expect(() =>
    journal.commit(run, 1, { input: { kind: "dispatch", binding: { ...binding, generation: 2 } }, at: 3 }),
  ).toThrow("Cannot");
  journal.commit(run, 1, { input: { kind: "expire" }, at: 101 });
  journal.commit(run, 2, { input: { kind: "reduce" }, at: 102 });
  expect(replay(journal.history(run)).disposition).toBe("expired");
});

test("receiver refuses different bytes under the same operation", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  journal.admit(admission, 1);
  const checker = receiver(`${dir.path}/app.sqlite`, false);
  const { request } = journal.commit(run, 0, { input: { kind: "reduce" }, at: 2 }) ?? {};
  if (!request) {
    throw new Error("missing durable request");
  }
  await expect(checker.send(request)).rejects.toThrow("connection lost");
  expect(() => checker.lookup({ ...request, payload: "changed" })).toThrow("changed request");
});
