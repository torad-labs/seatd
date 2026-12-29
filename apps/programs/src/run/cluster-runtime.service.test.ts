import { expect, test } from "bun:test";
import { type Capability, type ClusterSpec, cap } from "@seatd/program/capabilities";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import {
  deterministicUuidV4,
  resolveCapabilityAction,
  startupOrder,
  teardownOrder,
} from "./cluster-order.policy.ts";
import { catalogOf } from "./endpoint-catalog.policy.ts";
import { Evidence } from "./endpoint-evidence.policy.ts";
import { beginCleanup, finishCleanup, handleDrainFinalizer } from "./finalizer.policy.ts";
import type { Request } from "./reactions.policy.ts";
import type { Cut } from "./reactions.types.ts";

const CLEANUP_MS = 5000;
const USAGE_TOKENS = 42;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const endpoint = {
  template: { id: "w", cwd: "/tmp/work", workspace: "shared" as const, argv: ["w"], adapter: "t" },
  catalog: { adapter: "t", revision: "1" },
  actions: ["act"],
  cleanupMs: 1000,
};

test("startupOrder starts dependencies first and teardownOrder drains dependents before providers", () => {
  const terminal = cap.endpoint("term", { kind: "terminal", mode: "exclusive", endpoint });
  const agent = cap.endpoint("agent", {
    kind: "pipe-agent",
    mode: "exclusive",
    endpoint: { ...endpoint, actions: ["prompt"] },
    dependsOn: ["term"],
  });
  const checker = cap.endpoint("checker", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: { ...endpoint, actions: ["verify"] },
    dependsOn: ["agent"],
  });
  const caps: readonly Capability[] = [checker, agent, terminal];
  expect(startupOrder(caps).map((entry) => entry.id)).toEqual(["term", "agent", "checker"]);
  expect(teardownOrder(caps).map((entry) => entry.id)).toEqual(["checker", "agent", "term"]);

  const clusterSpec: ClusterSpec = {
    name: "preview",
    caps: ["term", "agent", "checker"],
    wires: [],
    budget: { maxActions: 10, timeoutMs: 10_000 },
    drainOrder: ["agent", "checker", "term"],
  };
  expect(teardownOrder(caps, [clusterSpec]).map((entry) => entry.id)).toEqual(["checker", "agent", "term"]);
});

const requested: Cut = {
  phase: "closed",
  disposition: "graduated",
  event: "verified",
  cause: 1,
  deadline: 1,
  remaining: 0,
  state: {},
  finalizers: [
    { id: "workspace", action: "release", seq: 1, epoch: 1, status: "armed" },
    { id: "client", action: "close", seq: 2, epoch: 1, status: "armed" },
  ],
};

test("graduation waits for the whole LIFO stack and retirement; a failed cleanup fences a late drain", () => {
  const pending = beginCleanup(requested);
  expect(pending.disposition).toBe("settling");
  expect(() => handleDrainFinalizer(pending, "workspace")).toThrow("LIFO");
  const partial = handleDrainFinalizer(pending, "client");
  expect(() => finishCleanup(partial, { result: "proven" })).toThrow("Missing finalizer evidence");
  const drained = handleDrainFinalizer(partial, "workspace");
  expect(drained.disposition).toBe("settling");
  expect(finishCleanup(drained, { result: "proven" }).disposition).toBe("graduated");

  const failed = finishCleanup(partial, { result: "failed" });
  expect(failed.disposition).toBe("failure");
  expect(failed.finalizers?.[0]).toMatchObject({ id: "workspace", status: "draining" });
  expect(() => handleDrainFinalizer(failed, "workspace")).toThrow();
  expect(() => finishCleanup(failed, { result: "proven" })).toThrow();
});

test("a failed cleanup marked as keeping the result leaves a drained run the outcome it closed with", () => {
  const pending = beginCleanup(requested);
  const drained = handleDrainFinalizer(handleDrainFinalizer(pending, "client"), "workspace");
  const kept = finishCleanup(drained, { result: "failed", isResultKept: true });
  expect(kept).toMatchObject({ cleanup: "failed", disposition: "graduated" });
  expect(kept.pendingDisposition).toBeUndefined();
  expect(finishCleanup(drained, { result: "failed" })).toMatchObject({
    cleanup: "failed",
    disposition: "failure",
  });
  expect(() => finishCleanup(kept, { result: "proven" })).toThrow("No pending");
});

test("resolveCapabilityAction routes qualified and unique unqualified actions and rejects ambiguity", () => {
  const a = cap.endpoint("alpha", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: { ...endpoint, actions: ["run", "onlyA"] },
  });
  const b = cap.endpoint("beta", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: { ...endpoint, actions: ["run", "onlyB"] },
  });
  const caps = [a, b];

  expect(resolveCapabilityAction(caps, "alpha.run")?.capability.id).toBe("alpha");
  expect(resolveCapabilityAction(caps, "beta.run")?.capability.id).toBe("beta");
  expect(resolveCapabilityAction(caps, "onlyA")?.capability.id).toBe("alpha");
  expect(resolveCapabilityAction(caps, "run")).toBeUndefined();

  // A dot in an ID or in an action's own name does not hide the owner.
  const dotted = [
    { id: "lab.tool", actions: ["measure", "repo.check"] },
    { id: "lab", actions: ["tool.weigh"] },
  ].map(({ id, actions }) =>
    cap.endpoint(id, { kind: "pipe-tool", mode: "exclusive", endpoint: { ...endpoint, actions } }),
  );
  const routed = (name: string): [string, string] | undefined => {
    const match = resolveCapabilityAction(dotted, name);
    return match && [match.capability.id, match.action];
  };
  expect(routed("lab.tool.measure")).toEqual(["lab.tool", "measure"]);
  expect(routed("lab.tool.repo.check")).toEqual(["lab.tool", "repo.check"]);
  expect(routed("lab.tool.weigh")).toEqual(["lab", "tool.weigh"]);
  expect(routed("lab.measure")).toBeUndefined();
});

test("deterministicUuidV4 produces stable UUIDv4 IDs", () => {
  const first = deterministicUuidV4(["server", "/tmp/work", "server"]);
  const second = deterministicUuidV4(["server", "/tmp/work", "server"]);
  const other = deterministicUuidV4(["server", "/tmp/other", "server"]);
  expect(first).toBe(second);
  expect(first).not.toBe(other);
  expect(first).toMatch(UUID_V4_RE);
});

function buildAgentTurnCatalogFrame(): PipeStreamV2Frame {
  return {
    v: 2,
    seq: 1,
    at: 1,
    source: "src-1",
    child: 1,
    kind: "catalog",
    catalogRev: 1,
    adapter: "agent-turn:mock",
    revision: "1",
    interfaces: ["seatd/agent-turn@1"],
    evidenceKinds: ["protocol"],
    actions: {
      prompt: { type: "object", required: ["brief"], properties: { brief: { type: "string" } } },
    },
    facts: {
      "turn.started": {
        type: "object",
        required: ["id", "turnId", "generation"],
        properties: { id: { type: "string" } },
      },
      "turn.completed": {
        type: "object",
        required: ["id", "turnId", "outcome", "generation"],
        properties: { id: { type: "string" } },
      },
      application: {
        type: "object",
        required: ["id", "receipt"],
        properties: { id: { type: "string" }, receipt: { type: "object" } },
      },
    },
  };
}

function feedAgentTurnFrames(evidence: Evidence): void {
  const base = { v: 2 as const, source: "src-1", child: 1, generation: 1, catalogRev: 1 };
  evidence.observe({
    ...base,
    seq: 2,
    at: 2,
    kind: "action",
    actionId: evidence.id,
    sender: "seat-1",
    action: "prompt",
    args: { brief: "fix test" },
  });
  evidence.observe({
    ...base,
    seq: 3,
    at: 3,
    kind: "fact",
    factId: "f1",
    revision: "1",
    evidence: "protocol",
    fact: "turn.started",
    payload: { id: evidence.id, turnId: "t1", generation: 1, model: "model-x", checkpoint: "ckpt-7" },
  });
  evidence.observe({
    ...base,
    seq: 4,
    at: 4,
    kind: "fact",
    factId: "f2",
    revision: "1",
    evidence: "protocol",
    fact: "application",
    payload: {
      id: evidence.id,
      receipt: {
        application: "app-1",
        outcome: "completed",
        turnId: "t1",
        generation: 1,
        model: "model-x",
        checkpoint: "ckpt-7",
        usage: { quantity: USAGE_TOKENS, unit: "tokens", measurement: "exact" },
      },
    },
  });
}

test("Evidence validates seatd/agent-turn@1 catalogs and captures turn facts + provenance", () => {
  const agentEndpoint = {
    template: {
      id: "agent",
      cwd: "/tmp/work",
      workspace: "shared" as const,
      argv: ["agent"],
      adapter: "agent-turn:mock",
    },
    catalog: { adapter: "agent-turn:mock", revision: "1" },
    actions: ["prompt"],
    cleanupMs: CLEANUP_MS,
  };
  const verifiedCatalog = catalogOf(agentEndpoint, buildAgentTurnCatalogFrame());
  const request: Request = {
    run: "r1",
    operation: '["root",0,"ask",0]',
    binding: { launch: "k1", realm: { run: "r1", id: "agent", revision: 1 }, child: "agent", generation: 1 },
    action: "agent.prompt",
    payload: JSON.stringify({ subject: "fix test", arguments: { brief: "fix test" } }),
    fingerprint: "fp1",
    inputVersion: 1,
    family: "prompt",
  };
  const evidence = new Evidence(request, "seat-1", verifiedCatalog);
  feedAgentTurnFrames(evidence);
  expect(evidence.turnFacts).toHaveLength(1);
  expect(evidence.result?.fields).toMatchObject({
    turnId: "t1",
    model: "model-x",
    checkpoint: "ckpt-7",
    usageQuantity: USAGE_TOKENS,
  });
});
