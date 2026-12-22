import { expect, test } from "bun:test";
import { verifyPlan } from "./verify.policy.ts";
import { abort, agent, branch, end, flow, loop, session, workflow } from "./workflow.ts";

const WORKER = session("worker", {
  adapter: "claude-stream",
  argv: ["claude"],
  cwd: "/work",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
});
const OLD = new Bun.CryptoHasher("sha256").update("old plan").digest("hex");
const draft = agent("draft", { session: WORKER, result: { ok: "boolean", title: "string" }, deadline: "1h" });
const PLAN = workflow(
  "carry",
  flow(
    loop([draft], { until: draft.output.ok, max: 3, exhausted: abort() }),
    branch(draft.output.ok, { yes: end(), no: abort() }),
  ),
);
const LOOP = Object.entries(PLAN.nodes).find(([, node]) => node.edges.some((edge) => edge.max !== undefined));

function codeOf(migration: unknown): string | undefined {
  const verdict = verifyPlan({ ...PLAN, migrations: [migration] });
  if (verdict.ok) {
    return undefined;
  }
  return verdict.diagnostics[0]?.code;
}

test("a plan says how an older one's run is carried into it, checked before any run is touched", () => {
  const id = LOOP?.[0] ?? "";
  expect(
    codeOf({
      from: OLD,
      nodes: { write: "draft" },
      outputs: { draft: { title: { from: "name" }, ok: { value: true } } },
      counters: [
        { node: id, outcome: "yes" },
        { node: "gone", outcome: "no", to: { node: id, outcome: "no" }, used: 1 },
      ],
    }),
  ).toBeUndefined();
  for (const refused of [
    { from: "short" },
    { from: OLD, nodes: { write: "absent" } },
    { from: OLD, nodes: { write: "draft", rewrite: "draft" } },
    { from: OLD, outputs: { draft: { missing: { value: 1 } } } },
    { from: OLD, outputs: { draft: { ok: { value: "yes" } } } },
    { from: OLD, outputs: { draft: { ok: { from: "a", value: true } } } },
    { from: OLD, outputs: { absent: {} } },
    { from: OLD, counters: [{ node: id, outcome: "no", to: { node: "draft", outcome: "accepted" } }] },
    { from: OLD, counters: [{ node: id, outcome: "no", used: 1 }] },
  ]) {
    expect(codeOf(refused)).toBe("migration");
  }
  expect(verifyPlan({ ...PLAN, migrations: [{ from: OLD }, { from: OLD }] }).ok).toBe(false);
});
