import { expect, test } from "bun:test";
import type { WorkflowPlan } from "@seatd/workflow/plan";
import { planOf, running, STEP, WAIT, worker } from "./_fixtures.ts";
import { died, PLAN, RESOLVER, resolving, sent } from "./_resolver-scene.ts";
import { settle } from "./advance.machine.ts";
import type { Effect } from "./graph.types.ts";
import { brief } from "./managed.adapter.ts";
import { decodeRecovery } from "./resolver.policy.ts";

/* What a resolver is asked to do, and what a run says of the one that could not. */

const LONGEST = 2000;

test("a resolver is told to remove the cause, and what the run would refuse", () => {
  const promptOf = (plan: WorkflowPlan): string => {
    const { run, resolver } = resolving(plan);
    return JSON.parse(brief(run, resolver)).prompt;
  };
  const again = promptOf(PLAN);
  expect(again).toContain("remove the cause in your working folder");
  expect(again).toContain('{"action":"abort","reason":');
  expect(again).not.toContain("cannot be run again");
  // One attempt was all the step had, so asking to run it again would only end the run.
  const once = promptOf({ ...PLAN, nodes: { ...PLAN.nodes, work: { ...worker("done"), attempts: 1 } } });
  expect(once).toContain("The step cannot be run again, because it has used all of its attempts (1).");
  expect(once).not.toContain('"action":"retry"');
});

test.each([
  [
    { action: "abort", reason: "  a virtual machine holds the file open  " },
    "gave up: a virtual machine holds the file open",
  ],
  [{ action: "abort" }, "gave up: it did not say why"],
  [{ action: "abort", reason: "" }, "gave up: it did not say why"],
  [{ action: "abort", reason: "x".repeat(LONGEST * 2) }, `gave up: ${"x".repeat(LONGEST)}`],
])("a run says why its resolver gave up: %p", (answer, why) => {
  const { run, resolver } = resolving();
  const reply = decodeRecovery(run, resolver, JSON.stringify(answer));
  settle(run, resolver, { ...reply, at: 2, evidence: "abort" });
  expect(run).toMatchObject({ status: "abort", reason: `the resolver ${why}` });
  expect(resolver.reason).toBe(run.reason);
});

test("a retry the step cannot have is told apart from a resolver that gave up", () => {
  const { run, resolver } = resolving({
    ...PLAN,
    nodes: { ...PLAN.nodes, work: { ...worker("done"), attempts: 1 } },
  });
  const reply = decodeRecovery(run, resolver, '{"action":"retry"}');
  settle(run, resolver, { ...reply, at: 2, evidence: "retry" });
  expect(run).toMatchObject({
    status: "abort",
    reason: "the resolver asked to run the step again, and it cannot be: it has used all of its attempts (1)",
  });
});

test("the resolver of a parallel arm says why the arm gave up, though the run goes on", () => {
  const run = running("arm", {
    ...planOf({
      work: { ...STEP, kind: "fork", join: "merge", edges: [{ outcome: "only", target: "only" }] },
      only: worker("merge"),
      merge: {
        ...WAIT,
        kind: "join",
        mode: "all",
        members: ["only"],
        edges: ["accepted", "failed", "cancelled", "replaced", "resolved"].map((outcome) => ({
          outcome,
          target: "done",
        })),
      },
    }),
    resolver: RESOLVER,
  });
  const first = sent(run);
  died(run, first);
  first.cleanup = "settled";
  const resolver = sent(run);
  const reply = decodeRecovery(run, resolver, '{"action":"abort","reason":"the disk is full"}');
  settle(run, resolver, { ...reply, at: 2, evidence: "abort" });
  expect(run.status).toBe("end");
  expect(run.effects.at(-1)?.reason).toBe("the resolver gave up: the disk is full");
});

test("an action sent before this brief keeps the one its journal proves", () => {
  const { run, resolver } = resolving();
  const { recovery } = resolver;
  if (recovery === undefined) {
    throw new Error("missing recovery");
  }
  const old: Effect = { ...resolver, recovery: { ...recovery, format: "object" } };
  expect(JSON.parse(brief(run, old)).prompt).toBe(
    'Inspect the failed attempt. Reply with one JSON object and nothing else: {"action":"substitute","outcome":"<one of outcomes>","output":{...}}, where output is an object holding every field in result, not a string; or {"action":"retry"} only if repeating the step is safe, or {"action":"abort"}.',
  );
});
