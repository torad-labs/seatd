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
import { endpointAction } from "./endpoint-identity.policy.ts";
import type { Request } from "./reactions.policy.ts";
import { ServicePool, type ServiceTicketRecord, type ServiceTicketStore } from "./service-pool.service.ts";

const WAIT_DEADLINE_MS = 5000;
const USAGE_TOKENS = 42;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

class MemoryTicketStore implements ServiceTicketStore {
  private readonly rows = new Map<string, ServiceTicketRecord>();

  listServiceTickets(serviceId: string): ServiceTicketRecord[] {
    return [...this.rows.values()]
      .filter((row) => row.serviceId === serviceId)
      .toSorted((a, b) => a.seq - b.seq);
  }

  saveServiceTicket(record: ServiceTicketRecord): void {
    this.rows.set(`${record.serviceId}:${record.run}`, record);
  }

  deleteServiceTicket(serviceId: string, run: string): void {
    this.rows.delete(`${serviceId}:${run}`);
  }
}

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
});

test("a dot in a capability's ID or in an action's name does not hide the action's owner", () => {
  const caps = [
    { id: "lab.tool", actions: ["measure", "repo.check"] },
    { id: "lab", actions: ["tool.weigh"] },
  ].map(({ id, actions }) =>
    cap.endpoint(id, { kind: "pipe-tool", mode: "exclusive", endpoint: { ...endpoint, actions } }),
  );
  const routed = (name: string): [string, string] | undefined => {
    const match = resolveCapabilityAction(caps, name);
    return match && [match.capability.id, match.action];
  };
  expect(routed("lab.tool.measure")).toEqual(["lab.tool", "measure"]);
  expect(routed("lab.tool.repo.check")).toEqual(["lab.tool", "repo.check"]);
  expect(routed("lab.tool.weigh")).toEqual(["lab", "tool.weigh"]);
  expect(routed("lab.measure")).toBeUndefined();
});

test("an endpoint gets its own name for an action, without its capability's ID", () => {
  const plain = { endpoint: { ...endpoint, actions: ["repo.check"] } };
  expect(endpointAction(plain, "repo.check")).toBe("repo.check");
  expect(endpointAction({ ...plain, capId: "lab.tool" }, "lab.tool.repo.check")).toBe("repo.check");
  expect(endpointAction({ ...plain, capId: "repo" }, "repo.check")).toBe("repo.check");
  expect(endpointAction({ endpoint, capId: "lab.tool" }, "lab.tool.act")).toBe("act");
});

test("ServicePool enforces capacity + queue and releases only the cancelled client's ticket", async () => {
  const store = new MemoryTicketStore();
  const pool = new ServicePool(store);
  const service = cap.service("builds", {
    mode: "shared-service",
    revision: "r1",
    capacity: 2,
    queue: 1,
    actions: ["compile"],
  });
  const abort = new AbortController();
  const deadline = Date.now() + WAIT_DEADLINE_MS;

  const clientA = await pool.acquire("run-a", service, { signal: abort.signal, deadline });
  const clientB = await pool.acquire("run-b", service, { signal: abort.signal, deadline });
  expect(pool.activeRuns("builds")).toEqual(["run-a", "run-b"]);

  const queuedC = pool.acquire("run-c", service, { signal: abort.signal, deadline });
  await expect(pool.acquire("run-d", service, { signal: abort.signal, deadline })).rejects.toThrow("full");

  pool.release("builds", "run-a", service.capacity);
  const clientC = await queuedC;
  expect(pool.isTicketActive("builds", "run-a", clientA.ticketId)).toBe(false);
  expect(pool.isTicketActive("builds", "run-b", clientB.ticketId)).toBe(true);
  expect(pool.isTicketActive("builds", "run-c", clientC.ticketId)).toBe(true);
});

test("deterministicUuidV4 produces stable UUIDv4 IDs and pre-aborted ServicePool acquire rejects immediately", async () => {
  const first = deterministicUuidV4(["server", "/tmp/work", "server"]);
  const second = deterministicUuidV4(["server", "/tmp/work", "server"]);
  const other = deterministicUuidV4(["server", "/tmp/other", "server"]);
  expect(first).toBe(second);
  expect(first).not.toBe(other);
  expect(first).toMatch(UUID_V4_RE);

  const pool = new ServicePool(new MemoryTicketStore());
  const service = cap.service("builds", {
    mode: "shared-service",
    revision: "r1",
    capacity: 1,
    queue: 1,
    actions: ["compile"],
  });
  const deadline = Date.now() + WAIT_DEADLINE_MS;
  await pool.acquire("run-1", service, { signal: new AbortController().signal, deadline });
  const preAborted = new AbortController();
  preAborted.abort(new Error("already-aborted"));
  await expect(pool.acquire("run-2", service, { signal: preAborted.signal, deadline })).rejects.toThrow(
    "already-aborted",
  );
  expect(pool.activeRuns("builds")).toEqual(["run-1"]);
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
    cleanupMs: WAIT_DEADLINE_MS,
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
