import { expect, test } from "bun:test";
import type { Artifact, WorkflowPlan } from "./plan.types.ts";
import { verifyPlan } from "./verify.policy.ts";
import {
  agent,
  all,
  branch,
  decision,
  end,
  flow,
  human,
  implementation,
  session,
  workflow,
} from "./workflow.ts";

const WIDTH = 25;
const CODE = 'await Bun.write(Bun.stdout, JSON.stringify({ outcome: "left", output: {} }));';
const ARTIFACT: Artifact = { code: CODE, sha256: Bun.CryptoHasher.hash("sha256", CODE, "hex") };
const SEAT = session("worker", {
  adapter: "acp",
  argv: ["agent"],
  cwd: ".",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
});
const OPTIONS = { session: SEAT, deadline: "1h" } as const;

function choice(name: string): ReturnType<typeof decision> {
  return decision(name, {
    outcomes: ["left", "right"],
    run: implementation("./worker.ts", "choose"),
  });
}

const ARMS = Array.from({ length: WIDTH }, (_, index) => choice(`pick-${index}`));

/** Unit fixtures supply already bundled programs, without reading files or running any project code. */
function planFor(body: Parameters<typeof workflow>[1]): WorkflowPlan {
  const { nodes, ...plan } = workflow("wide", body);
  const pinned = Object.entries(nodes).map(([id, node]) => {
    if ("run" in node) {
      const { run: _run, ...call } = node;
      return [id, { ...call, artifact: ARTIFACT }] as const;
    }
    return [id, node] as const;
  });
  return { ...plan, nodes: Object.fromEntries(pinned) };
}

test("a wide all join with unused choices does not enumerate 2^25 histories", () => {
  const plan = planFor(flow(all(...ARMS), end()));
  expect(verifyPlan(plan)).toMatchObject({ ok: true, demand: { sessions: 0, slots: 0, escalations: 0 } });
});

test("an observed non-first outcome still leads to its unsafe continuation", () => {
  const observed = choice("route");
  const safe = agent("safe", OPTIONS);
  const read = agent("read", { ...OPTIONS, reads: [safe.output] });
  const route = branch(observed.outcome.is("right"), { yes: read, no: safe });
  const report = verifyPlan(planFor(flow(all(...ARMS, observed), route, end())));
  if (report.ok) {
    throw new Error("An unproduced read was accepted");
  }
  expect(report.diagnostics[0]?.code).toBe("output");
  expect(report.diagnostics[0]?.trace).toContain("route: right");
});

test("published gate failures remain distinguishable without an outcome comparison", () => {
  const draft = agent("draft", OPTIONS);
  const gate = human("approve", { protects: [draft.output], role: "reviewer", deadline: "1h" });
  const lock = agent("lock", { ...OPTIONS, requires: [gate.receipt] });
  const report = verifyPlan(planFor(flow(draft, all(gate, ...ARMS), lock, end())));
  expect(report).toMatchObject({ ok: false, diagnostics: [{ code: "receipt" }] });
});
