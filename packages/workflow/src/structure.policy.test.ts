import { expect, test } from "bun:test";
import { verifyPlan } from "./verify.policy.ts";
import { agent, end, flow, session, workflow } from "./workflow.ts";

const WORKER = session("worker", {
  adapter: "acp",
  argv: ["agent"],
  cwd: ".",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
});
const BODY = flow(agent("work", { session: WORKER, deadline: "1h", result: { ok: "boolean" } }), end());

test("a plan carries the group its workflow names, and one that names none is the plan it was", () => {
  const plain = workflow("plain", BODY);
  expect(Object.keys(plain)).toEqual(["version", "name", "start", "nodes", "sessions", "cases"]);
  const grouped = workflow("plain", BODY, { group: "batch-review" });
  expect(verifyPlan(grouped)).toMatchObject({ ok: true, plan: { ...plain, group: "batch-review" } });
});

test.each([
  { group: "" },
  { group: " " },
  { group: null },
  { group: ["batch"] },
  { group: { name: "batch" } },
])("a plan with $group for its group is refused", ({ group }) => {
  expect(verifyPlan({ ...workflow("plain", BODY), group })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "group" }],
  });
});
