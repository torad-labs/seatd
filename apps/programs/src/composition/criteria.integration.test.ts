import { expect, test } from "bun:test";
import { compileReactions, verifyReactions } from "@seatd/program/reactions";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../run/reactions.policy.ts";
import { admission, binding, objective, rules, run } from "./_inspection.ts";

const criterion = { fields: ["fit", "seal"], limit: 3 };
const goal: typeof admission.objective = { ...objective, criterion };
const plan = compileReactions("inspection", rules, { objective: goal });

test("criteria cannot be dropped, forged or repeated without bound", () => {
  expect(() => verifyReactions(admission.plan, goal)).toThrow("objective");
  expect(() =>
    compileReactions("inspection", rules, { objective: { ...goal, criterion: { ...criterion, limit: 0 } } }),
  ).toThrow("finite");
  using db = new WorkflowStore(":memory:");
  const journal = new ReactionStore(db);
  journal.admit({ ...admission, objective: goal, plan }, 1);
  journal.commit(run, 0, { input: { kind: "reduce" }, at: 2 });
  const { request } = journal.commit(run, 1, { input: { kind: "dispatch", binding }, at: 2 }) ?? {};
  if (!request) {
    throw new Error("Missing request");
  }
  expect(() =>
    journal.commit(run, 2, {
      input: {
        kind: "receipt",
        receipt: { request, application: "first", outcome: "check.passed", findings: { fit: true } },
      },
      at: 2,
    }),
  ).toThrow("Incomplete");
  expect(journal.read(run).cut.phase).toBe("sent");
});

for (const [passing, expected, count] of [
  [1, "success", 1],
  [2, "success", 2],
  [0, "exhausted", criterion.limit],
] as const) {
  test(`same program with first complete report at ${passing}: ${expected}`, () => {
    using db = new WorkflowStore(":memory:");
    const journal = new ReactionStore(db);
    journal.admit({ ...admission, objective: goal, plan }, 1);
    journal.commit(run, 0, { input: { kind: "reduce" }, at: 2 });
    for (let round = 1; round <= criterion.limit; round += 1) {
      const { revision, cut } = journal.read(run);
      if (cut.phase === "closed") {
        break;
      }
      const { request } =
        journal.commit(run, revision, { input: { kind: "dispatch", binding }, at: 2 }) ?? {};
      if (!request) {
        throw new Error("Missing request");
      }
      const findings = { fit: true, seal: round === passing };
      const receipt = { request, application: `part-${round}`, outcome: "check.passed", findings } as const;
      journal.commit(run, revision + 1, { input: { kind: "receipt", receipt }, at: 2 });
      journal.commit(run, journal.read(run).revision, { input: { kind: "reduce" }, at: 2 });
      const retry = { ...receipt, findings: { seal: findings.seal, fit: true } };
      journal.commit(run, journal.read(run).revision, { input: { kind: "receipt", receipt: retry }, at: 2 });
      const conflict = { ...receipt, findings: { ...findings, fit: false } };
      expect(() =>
        journal.commit(run, journal.read(run).revision, {
          input: { kind: "receipt", receipt: conflict },
          at: 2,
        }),
      ).toThrow("Conflicting");
    }
    const history = journal.history(run);
    const reversed = compileReactions("inspection", rules.toReversed(), { objective: goal });
    const final = replay({ ...history, admission: { ...history.admission, plan: reversed } });
    expect(final.disposition).toBe(expected);
    expect(final.assessments).toHaveLength(count);
    expect(new Set(final.assessments?.map((receipt) => receipt.request.operation)).size).toBe(count);
  });
}
