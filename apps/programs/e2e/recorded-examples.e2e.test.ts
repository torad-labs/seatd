import { expect, test } from "bun:test";
import { cap, type EndpointCapability, type ServiceCapability } from "@seatd/program/capabilities";
import { buildProgram } from "@seatd/program/compiler";
import type { CheckObjective } from "@seatd/program/reactions";
import { simulateProgram } from "../src/composition/program-router.ts";
import { replay } from "../src/run/reactions.policy.ts";

const EXAMPLES = `${import.meta.dir}/../../../examples/workflows`;
const LIMIT_MS = 60_000;

function agentCap(name: string, actions: readonly string[]): EndpointCapability {
  return cap.endpoint(name, {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: { id: name, adapter: "agy", argv: ["agy"], cwd: "/work", workspace: "isolated" },
      catalog: { adapter: "agy", revision: "1" },
      actions,
      cleanupMs: 5000,
    },
  });
}

const CHECKER_CAP: ServiceCapability = cap.service("receipt-checker", {
  mode: "shared-service",
  revision: "1",
  capacity: 2,
  queue: 8,
  actions: ["receipt", "questions"],
});

const RESEARCHER_CAP: EndpointCapability = agentCap("researcher", [
  "draft",
  "approval",
  "lock",
  "measure",
  "wrapup",
  "answer",
]);
const ASTRA_CAP: EndpointCapability = agentCap("astra", ["review"]);
const CARBON_CAP: EndpointCapability = agentCap("carbon", ["review"]);
const BRAINSTORMER_CAP: EndpointCapability = agentCap("brainstormer", ["brainstorm"]);

const RESEARCH_OBJECTIVE: CheckObjective = {
  action: "draft",
  timeoutMs: 21_600_000,
  caps: [RESEARCHER_CAP, ASTRA_CAP, CARBON_CAP, CHECKER_CAP],
  contract: {
    scope: "research-study",
    limit: 16,
    proof: "receipt.checked",
    effects: {
      draft: { input: { topic: "string" }, outcomes: { "draft.done": { text: "string" } } },
      "astra.review": {
        input: { draft: "string" },
        outcomes: { "review.done": { hasBlockingFindings: "boolean" } },
      },
      approval: { input: { draft: "string" }, outcomes: { "approval.done": { approved: "boolean" } } },
      lock: { input: { draft: "string" }, outcomes: { "lock.done": {} } },
      measure: { input: { draft: "string" }, outcomes: { "measure.done": { channel: "string" } } },
      receipt: { input: { channel: "string" }, outcomes: { "receipt.checked": { ok: "boolean" } } },
    },
  },
};

const CLOSEOUT_OBJECTIVE: CheckObjective = {
  action: "measure",
  timeoutMs: 21_600_000,
  caps: [RESEARCHER_CAP, BRAINSTORMER_CAP, CHECKER_CAP],
  contract: {
    scope: "closeout-desk",
    limit: 12,
    proof: "draft.done",
    effects: {
      measure: { input: { study: "string" }, outcomes: { "measure.done": { channel: "string" } } },
      receipt: { input: { channel: "string" }, outcomes: { "receipt.checked": { ok: "boolean" } } },
      wrapup: { input: { study: "string" }, outcomes: { "wrapup.done": { hasQuestions: "boolean" } } },
      brainstorm: { input: { study: "string" }, outcomes: { "brainstorm.done": { ideas: "string" } } },
      answer: { input: { study: "string" }, outcomes: { "answer.done": { answers: "string" } } },
      draft: { input: { ideas: "string", answers: "string" }, outcomes: { "draft.done": {} } },
    },
  },
};

test(
  "the research example compiles to unified v2, revises after findings and rejection, and replays cleanly",
  async () => {
    const plan = await buildProgram(`${EXAMPLES}/research.ts`, RESEARCH_OBJECTIVE);
    expect(plan).toMatchObject({ version: 2, name: "research" });

    const revised = await simulateProgram(plan, {
      subject: "study-005",
      reports: [
        { application: "d1", outcome: "draft.done", fields: { text: "V1" } },
        { application: "r1", outcome: "review.done", fields: { hasBlockingFindings: true } },
        { application: "d2", outcome: "draft.done", fields: { text: "V2" } },
        { application: "r2", outcome: "review.done", fields: { hasBlockingFindings: false } },
        { application: "a1", outcome: "approval.done", fields: { approved: false } },
        { application: "d3", outcome: "draft.done", fields: { text: "V3" } },
        { application: "r3", outcome: "review.done", fields: { hasBlockingFindings: false } },
        { application: "a2", outcome: "approval.done", fields: { approved: true } },
        { application: "l1", outcome: "lock.done", fields: {} },
        { application: "m1", outcome: "measure.done", fields: { channel: "receipts/005.json" } },
        { application: "c1", outcome: "receipt.checked", fields: { ok: true } },
      ],
    });
    const replayed = replay(revised);
    expect(replayed).toMatchObject({ disposition: "success", values: { draft: "V3" } });
    const lockDispatches = revised.entries
      .filter((entry) => entry.input.kind === "dispatch" && entry.cut.request?.action === "lock")
      .map((entry) => JSON.parse(entry.cut.request?.payload ?? "{}"));
    expect(lockDispatches).toEqual([{ subject: "study-005", arguments: { draft: "V3" } }]);
  },
  LIMIT_MS,
);

test(
  "the closeout example compiles to unified v2 and handles open questions, no questions, and failed receipts",
  async () => {
    const plan = await buildProgram(`${EXAMPLES}/closeout.ts`, CLOSEOUT_OBJECTIVE);
    expect(plan).toMatchObject({ version: 2, name: "closeout" });

    const withQuestions = await simulateProgram(plan, {
      subject: "005",
      reports: [
        { application: "m1", outcome: "measure.done", fields: { channel: "receipts/005.json" } },
        { application: "c1", outcome: "receipt.checked", fields: { ok: true } },
        { application: "w1", outcome: "wrapup.done", fields: { hasQuestions: true } },
        { application: "b1", outcome: "brainstorm.done", fields: { ideas: "test at full scale" } },
        { application: "a1", outcome: "answer.done", fields: { answers: "full" } },
        { application: "d1", outcome: "draft.done", fields: {} },
      ],
    });
    expect(replay(withQuestions)).toMatchObject({
      disposition: "success",
      values: { ideas: "test at full scale", answers: "full" },
    });

    const noQuestions = await simulateProgram(plan, {
      subject: "005",
      reports: [
        { application: "m1", outcome: "measure.done", fields: { channel: "receipts/005.json" } },
        { application: "c1", outcome: "receipt.checked", fields: { ok: true } },
        { application: "w1", outcome: "wrapup.done", fields: { hasQuestions: false } },
        { application: "b1", outcome: "brainstorm.done", fields: { ideas: "ship" } },
        { application: "d1", outcome: "draft.done", fields: {} },
      ],
    });
    expect(replay(noQuestions)).toMatchObject({ disposition: "success", values: { ideas: "ship" } });

    const failedReceipt = await simulateProgram(plan, {
      subject: "005",
      reports: [
        { application: "m1", outcome: "measure.done", fields: { channel: "receipts/005.json" } },
        { application: "c1", outcome: "receipt.checked", fields: { ok: false } },
      ],
    });
    expect(replay(failedReceipt)).toMatchObject({ disposition: "failure" });
  },
  LIMIT_MS,
);
