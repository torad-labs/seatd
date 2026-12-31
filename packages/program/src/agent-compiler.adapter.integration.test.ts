import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram } from "./compiler.adapter.ts";
import { verifyProgramPlan } from "./reactions.policy.ts";

const AGENT_REVIEW_SOURCE = `
  import { cap, on, program, stop } from "@seatd/program";
  const Reviewer = cap.agent("reviewer", {
    provider: "claude",
    cwd: "/work/repo",
    sandbox: {
      deniedPaths: ["/work/repo/confirm"],
      readOnlyRoots: ["/work/repo"],
    },
    actions: {
      reviewDiff: {
        prompt: "Inspect the patch for regressions.",
        input: { diff: "string" },
        outcomes: {
          DiffReviewed: { verdict: "string", score: "number" },
          ReviewFailed: { reason: "string" },
        },
      },
    },
  });
  export default program({
    name: "agent-review",
    caps: [Reviewer],
    timeoutMs: 30000,
    limit: 2,
    rules: [
      on({ when: "program.started", requests: [Reviewer.actions.reviewDiff] }, (ev) =>
        Reviewer.actions.reviewDiff({ diff: ev.subject }),
      ),
      on({ when: Reviewer.ports.DiffReviewed, stops: ["success", "failure"] }, (ev) =>
        ev.verdict === "approve" && ev.score >= 8 ? stop("success") : stop("failure"),
      ),
      on({ when: Reviewer.ports.ReviewFailed, stops: ["failure"] }, () => stop("failure")),
    ],
  });
`;

test("buildProgram compiles cap.agent with typed outcome ports, sandbox roots, and prompt lowering", async () => {
  await withTree({ "agent.ts": AGENT_REVIEW_SOURCE }, async (tree) => {
    const plan = await buildProgram(`${tree}/agent.ts`);
    expect(verifyProgramPlan(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
    const agentCap = plan.caps?.[0];
    expect(agentCap?.kind).toBe("pipe-agent");
    if (agentCap?.kind !== "pipe-agent") {
      throw new Error("Expected pipe-agent capability");
    }
    expect(agentCap.endpoint.catalog).toEqual({
      adapter: "agent-turn:claude-stream",
      revision: "3",
    });
    expect(agentCap.endpoint.confinement).toEqual({
      provider: "isolate",
      profile: "agent-sandbox",
      deniedPaths: ["/work/repo/confirm"],
      readOnlyPaths: ["/work/repo"],
      network: "inherit",
    });
    expect(agentCap.endpoint.prompts?.reviewDiff).toEqual({
      brief: "Inspect the patch for regressions.",
      expectedSchema: {
        additionalProperties: false,
        properties: {
          score: { type: "number" },
          verdict: { type: "string" },
        },
        required: ["score", "verdict"],
        type: "object",
      },
    });
  });
});
