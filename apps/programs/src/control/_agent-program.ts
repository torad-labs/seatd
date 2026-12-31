import type { Endpoint } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import type { Catalog } from "../run/endpoint-catalog.policy.ts";
import { Evidence, payloadOf } from "../run/endpoint-evidence.policy.ts";
import type { Request } from "../run/reactions.types.ts";

const AGENT_PROGRAM_SOURCE = `
import { cap, monitor, on, program, stop } from "@seatd/program";
const Reviewer = cap.agent("reviewer", {
  provider: "claude",
  cwd: "/work/repo",
  sandbox: { deniedPaths: ["/work/repo/confirm"], readOnlyRoots: ["/work/repo"] },
  actions: {
    auditPatch: {
      prompt: "Audit the patch and emit verdict and score.",
      input: { diffPath: "string", branch: "string" },
      outcomes: { PatchAudited: { verdict: "string", score: "number" }, AuditFailed: {} },
    },
  },
});
const Gate = monitor("review-gate", {
  observes: ["program.started", Reviewer.ports.PatchAudited, Reviewer.ports.AuditFailed],
  state: {},
  initial: "idle",
  successStates: ["approved"],
  states: {
    idle: { kind: "cold", on: { "program.started": "auditing" } },
    auditing: {
      kind: "hot",
      on: {
        PatchAudited: (ev) => (ev.verdict === "approve" && ev.score >= 8 ? "approved" : "rejected"),
        AuditFailed: "rejected",
      },
    },
    approved: { kind: "cold" },
    rejected: { kind: "cold" },
  },
});
export default program({
  name: "patch-audit",
  caps: [Reviewer],
  specs: [Gate],
  timeoutMs: 30000,
  limit: 2,
  rules: [
    on({ when: "program.started", requests: [Reviewer.actions.auditPatch] }, (ev) =>
      Reviewer.actions.auditPatch({ diffPath: ev.subject, branch: "main" }),
    ),
    on({ when: Reviewer.ports.PatchAudited, stops: ["success", "failure"] }, (ev) =>
      ev.verdict === "approve" && ev.score >= 8 ? stop("success") : stop("failure"),
    ),
    on({ when: Reviewer.ports.AuditFailed, stops: ["failure"] }, () => stop("failure")),
  ],
});
`;

function claudeTurnCatalogFrame(): PipeStreamV2Frame {
  return {
    v: 2,
    child: 1,
    seq: 1,
    at: 1,
    source: "src-claude-1",
    kind: "catalog",
    catalogRev: 1,
    adapter: "agent-turn:claude-stream",
    revision: "3",
    interfaces: ["conversation@1", "seatd/agent-turn@1"],
    evidenceKinds: ["protocol"],
    actions: {
      prompt: {
        type: "object",
        required: ["brief"],
        properties: {
          brief: { type: "string" },
          context: { type: "object" },
          expectedSchema: { type: "object" },
        },
      },
      steer: {
        type: "object",
        required: ["turnActionId", "guidance"],
        properties: { turnActionId: { type: "string" }, guidance: { type: "string" } },
      },
      cancelTurn: {
        type: "object",
        required: ["turnActionId"],
        properties: { turnActionId: { type: "string" }, reason: { type: "string" } },
      },
    },
    facts: {
      "turn.started": { type: "object", required: ["id", "turnId", "generation"] },
      "turn.completed": { type: "object", required: ["id", "turnId", "outcome", "generation"] },
      application: {
        type: "object",
        required: ["id", "receipt"],
        properties: { id: { type: "string" }, receipt: { type: "object" } },
      },
    },
  };
}

function makeAuditRequest(): Request {
  return {
    run: "run-audit-1",
    operation: '["root",0,"audit",0]',
    binding: {
      launch: "launch-reviewer",
      realm: { run: "run-audit-1", id: "reviewer", revision: 1 },
      child: "reviewer",
      generation: 1,
    },
    action: "reviewer.auditPatch",
    payload: JSON.stringify({
      subject: "/work/repo/changes.diff",
      arguments: { diffPath: "/work/repo/changes.diff", branch: "main" },
    }),
    fingerprint: "fp-audit-1",
    inputVersion: 1,
    family: "reviewer.auditPatch",
  };
}

function protocolFact(options: {
  readonly seq: number;
  readonly factId: string;
  readonly fact: string;
  readonly parents?: readonly string[];
  readonly payload: JsonObject;
}): PipeStreamV2Frame {
  return {
    v: 2,
    source: "src-claude-1",
    generation: 1,
    child: 1,
    catalogRev: 1,
    seq: options.seq,
    at: options.seq,
    kind: "fact",
    factId: options.factId,
    fact: options.fact,
    revision: "3",
    parents: options.parents ?? [],
    evidence: "protocol",
    payload: options.payload,
  };
}

function completedTurnFrames(actionId: string, wirePayload: JsonObject): readonly PipeStreamV2Frame[] {
  const result = { verdict: "approve", score: 9 };
  return [
    {
      v: 2,
      source: "src-claude-1",
      generation: 1,
      child: 1,
      catalogRev: 1,
      seq: 2,
      at: 2,
      kind: "action",
      actionId,
      sender: "seat-reviewer",
      action: "prompt",
      args: wirePayload,
    },
    protocolFact({
      seq: 3,
      factId: "f-start",
      fact: "turn.started",
      payload: { id: actionId, turnId: "turn-99", generation: 1 },
    }),
    protocolFact({
      seq: 4,
      factId: "f-done",
      fact: "turn.completed",
      payload: { id: actionId, turnId: "turn-99", outcome: "completed", generation: 1, result },
    }),
    protocolFact({
      seq: 5,
      factId: "f-app",
      fact: "application",
      parents: ["f-done"],
      payload: {
        id: actionId,
        receipt: { application: "turn-99", turnId: "turn-99", outcome: "completed", generation: 1, result },
      },
    }),
  ];
}

function recordCompletedTurn(
  request: Request,
  options: { readonly catalog: Catalog; readonly endpoint: Endpoint; readonly wirePayload: JsonObject },
): Evidence {
  const evidence = new Evidence(request, "seat-reviewer", {
    catalog: options.catalog,
    endpoint: options.endpoint,
  });
  for (const frame of completedTurnFrames(payloadOf(request).id, options.wirePayload)) {
    evidence.observe(frame);
  }
  return evidence;
}

export { AGENT_PROGRAM_SOURCE, claudeTurnCatalogFrame, makeAuditRequest, recordCompletedTurn };
