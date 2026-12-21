import { expect, test } from "bun:test";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { CallNode, WorkflowCase, WorkflowPlan } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { planOf, running, WAIT } from "./_fixtures.ts";
import { fail, fence, resolveCase, settle } from "./advance.machine.ts";
import { bundleOf, membersOf } from "./capacity.policy.ts";
import { stopRun } from "./graph.machine.ts";
import { compareDecisions } from "./replay.service.ts";

const CHECKED = `import {agent, session, workflow} from "@seatd/workflow";
const seat = name => session(name, {argv:["worker"],cwd:"/tmp",workspace:"isolated",adapter:"acp",
  interfaces:["conversation@1"],actions:["input"]});
export default workflow("bundle", agent("candidate",{session:seat("build"),deadline:"1m",
  result:{revision:"string"},verifier:{session:seat("review"),deadline:"1m"}}));`;

test("a verifier inherits exactly its producer's slot even after reopening the frozen graph", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/checked.ts`;
  await Bun.write(path, CHECKED);
  const run = running("two", await buildWorkflow(path));
  bundleOf(run);
  const [producer] = run.effects;
  if (producer?.bundle === undefined) {
    throw new Error("no producer reservation");
  }
  const ids = membersOf(run, producer.bundle);
  expect(ids).toHaveLength(2);
  settle(run, fence(run, producer.id), {
    at: 1,
    evidence: "built",
    result: { outcome: "accepted", output: { revision: "a" } },
  });
  const recovered = structuredClone(run);
  bundleOf(recovered);
  const verifier = recovered.effects.at(-1);
  expect(verifier).toMatchObject({ bundle: producer.bundle, id: ids[1], inputs: [{ revision: "a" }] });
  expect(membersOf(recovered, producer.bundle)).toEqual(ids);
  if (verifier === undefined) {
    throw new Error("no verifier");
  }
  const cancelled = structuredClone(recovered);
  const [archived] = cancelled.effects;
  if (archived === undefined) {
    throw new Error("missing producer");
  }
  archived.cleanup = "settled";
  stopRun(cancelled, { status: "cancelled" });
  expect(cancelled.effects.at(-1)).toMatchObject({ state: "revoked", cleanup: "required" });
  const lost = structuredClone(recovered);
  fail(lost, fence(lost, verifier.id), { at: 2, reason: "unavailable", isUncertain: true });
  const substitute = {
    actor: { kind: "role", role: "reviewer" },
    at: 3,
    result: { outcome: "accepted", output: { ok: true } },
  } as const;
  expect(() => resolveCase(lost, "1:0", substitute)).toThrow("original evidence");
  expect(lost.accepted.map((r) => r.node)).not.toContain("candidate");
  settle(recovered, fence(recovered, verifier.id), {
    at: 2,
    evidence: "negative",
    result: { outcome: "accepted", output: { ok: false } },
  });
  expect(recovered.status).toBe("abort");
  expect(recovered.accepted.map((receipt) => receipt.node)).not.toContain("candidate");
});

function edited(value: string): WorkflowPlan {
  const code = `await Bun.stdout.write(JSON.stringify({outcome:"accepted",output:{value:${JSON.stringify(value)}}}));`;
  const unsafe = 'throw new Error("must not execute activity on replay");';
  const work: CallNode = {
    ...WAIT,
    deadlineMs: 30_000,
    kind: "decision",
    outcomes: ["accepted"],
    artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
    result: { value: "string" },
    edges: [{ outcome: "accepted", target: "land" }],
  };
  return planOf({
    work,
    land: {
      ...work,
      kind: "activity",
      effect: "reconcile",
      reads: [{ node: "work", field: "value" }],
      artifact: { code: unsafe, sha256: Bun.CryptoHasher.hash("sha256", unsafe, "hex") },
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
}

test("edited replay recomputes pure decisions and never runs or reuses an unmatched landing", async () => {
  const first = { node: "work", outcome: "accepted", output: { value: "old" } };
  const fixture: WorkflowCase = {
    name: "candidate",
    effects: ["work", "land"],
    terminal: "end",
    facts: [first, { node: "land", outcome: "accepted", output: { value: "published" } }],
  };
  const before = edited("old");
  const after = edited("new");
  expect(await compareDecisions(before, fixture, after)).toMatchObject({
    status: "unknown",
    node: "land",
    inputs: ["new"],
    changes: [{ node: "work", previous: first, current: { ...first, output: { value: "new" } } }],
  });
  await expect(compareDecisions(after, fixture, before)).rejects.toThrow("pinned code");
});
