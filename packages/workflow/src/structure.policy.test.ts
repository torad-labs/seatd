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

test("group is absent by default, explicit only as a nonblank name", () => {
  const plain = workflow("plain", BODY);
  expect(Object.keys(plain)).toEqual(["version", "name", "start", "nodes", "sessions", "cases"]);
  const grouped = workflow("plain", BODY, { group: "batch-review" });
  expect(verifyPlan(grouped)).toMatchObject({ ok: true, plan: { ...plain, group: "batch-review" } });

  for (const group of ["", " ", null, ["batch"], { name: "batch" }]) {
    expect(verifyPlan({ ...plain, group }), JSON.stringify(group)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "group" }],
    });
  }
});
