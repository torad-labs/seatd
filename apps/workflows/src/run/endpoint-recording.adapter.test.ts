import { expect, test } from "bun:test";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { Endpoint } from "@seatd/program/reactions";
import { catalogOf, payloadOf } from "./endpoint-evidence.policy.ts";
import { Recording } from "./endpoint-recording.adapter.ts";

const endpoint: Endpoint = {
  catalog: { adapter: "indexer", revision: "v1" },
  actions: ["index"],
  template: { id: "indexer", adapter: "indexer", cwd: "/tmp", argv: ["indexer"], workspace: "shared" },
  cleanupMs: 1000,
};
const binding = {
  launch: "launch",
  realm: { run: "realm", id: "owner", revision: 1 },
  child: "child",
  generation: 1,
};
const launch: ManagedLaunch = {
  launchKey: "key",
  seat: "worker",
  scoped: true,
  binding,
  session: "session",
  episode: "seat_1",
  declaration: "indexer",
  cwd: "/tmp",
  directory: "/tmp",
  status: "ready",
  source: "recording",
  child: 1,
  generation: 1,
};
const request = {
  run: "batch",
  operation: "one",
  action: "index",
  payload: "{}",
  family: "document",
  fingerprint: "digest",
  inputVersion: 1,
  binding,
} as const;
const envelope = { v: 2, source: "recording", child: 1, at: 1, catalogRev: 1 } as const;
const catalog = {
  ...envelope,
  ...endpoint.catalog,
  child: 0,
  seq: 1,
  interfaces: [],
  kind: "catalog",
  evidenceKinds: ["protocol"],
  actions: {
    index: {
      type: "object",
      required: ["request", "id"],
      properties: { id: { type: "string" }, request: { type: "object" } },
    },
  },
  facts: {
    application: {
      type: "object",
      required: ["id", "receipt"],
      properties: { id: { type: "string" }, receipt: { type: "object" } },
    },
  },
} as const;
const args = payloadOf(request);
const action = {
  ...envelope,
  seq: 2,
  kind: "action",
  generation: 1,
  action: "index",
  actionId: args.id,
  sender: "worker",
  args,
} as const;
const applied = {
  ...envelope,
  seq: 3,
  generation: 1,
  kind: "outcome",
  actionId: args.id,
  status: "applied",
} as const;
const transport = { id: args.id, sender: "worker", outcome: "applied", generation: 1, seq: 2 } as const;
const receipt = { application: "entry", request, outcome: "indexed", fields: { count: 1 } } as const;
const fact = {
  ...envelope,
  seq: 4,
  generation: 1,
  kind: "fact",
  fact: "application",
  evidence: "protocol",
  factId: "record",
  revision: "v1",
  payload: { id: args.id, receipt },
} as const;

function recording(): Recording {
  const journal = new Recording(launch, { frame: catalogOf(endpoint, catalog), offset: 0 }, request);
  journal.observe(action);
  journal.observe(applied);
  return journal;
}

test("requires the pinned catalog, including the application and request envelopes", () => {
  expect(() => catalogOf(endpoint, { ...catalog, adapter: "other" })).toThrow("catalog");
  expect(() => catalogOf(endpoint, { ...catalog, revision: "v2" })).toThrow("catalog");
  expect(() => catalogOf(endpoint, { ...catalog, facts: {} })).toThrow("catalog");
  const actions = { index: { type: "object" } };
  expect(() => catalogOf(endpoint, { ...catalog, actions })).toThrow("catalog");
});

test("neither delivery nor application alone proves an action; duplicate evidence agrees", () => {
  const journal = recording();
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
  journal.observe(fact);
  expect(journal.evidence.confirmed({ ...transport, outcome: "accepted" })).toBeUndefined();
  expect(journal.evidence.confirmed(transport)).toEqual(receipt);
  journal.observe({ ...fact, seq: 5 });
  const payload = { id: args.id, receipt: { ...receipt, outcome: "other" } };
  expect(() => journal.observe({ ...fact, seq: 6, payload })).toThrow("Conflicting");
});

test("a repeated action or a frame after closure breaks the recording", () => {
  expect(() => recording().observe({ ...action, seq: 4 })).toThrow("Conflicting endpoint action");
  const journal = recording();
  journal.observe({ ...envelope, seq: 4, kind: "closed", code: 0, isSealed: true });
  expect(() => journal.observe({ ...fact, seq: 5 })).toThrow("Discontinuous");
});

test("stale and inferred facts cannot answer the operation", () => {
  expect(() => recording().observe({ ...fact, source: "other" })).toThrow("Discontinuous");
  expect(() => recording().observe({ ...fact, generation: 2 })).toThrow("generation");
  expect(() => recording().observe({ ...fact, catalogRev: 2 })).toThrow("catalog");
  expect(() => recording().observe({ ...fact, evidence: "inferred" })).toThrow("Conflicting");
  const stale = { ...request, fingerprint: "changed" };
  const payload = { id: args.id, receipt: { ...receipt, request: stale } };
  expect(() => recording().observe({ ...fact, payload })).toThrow("Conflicting");
  expect(() => recording().evidence.confirmed({ ...transport, sender: "other" })).toThrow("transport");
});

test("the pre-write fence is not an application or a final refusal", () => {
  const journal = new Recording(launch, { frame: catalogOf(endpoint, catalog), offset: 0 }, request);
  journal.observe(action);
  journal.observe({ ...applied, status: "uncertain" });
  expect(journal.evidence.confirmed({ ...transport, outcome: "uncertain" })).toBeUndefined();
  journal.observe(fact);
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
  journal.observe({ ...applied, seq: 5 });
  expect(journal.evidence.confirmed(transport)).toEqual(receipt);
});

function promptRecording(): Recording {
  const prompt = { ...request, action: "agent.prompt", payload: '{"arguments":{"brief":"review"}}' };
  const agent = {
    ...catalog,
    interfaces: ["seatd/agent-turn@1"],
    actions: { prompt: { type: "object", required: ["brief"], properties: { brief: { type: "string" } } } },
    facts: {
      ...catalog.facts,
      "turn.started": { type: "object" },
      "turn.completed": { type: "object" },
    },
  } as const;
  const frame = catalogOf({ ...endpoint, actions: ["prompt"] }, agent);
  const journal = new Recording(launch, { frame, offset: 0 }, prompt);
  journal.observe({ ...action, action: "prompt", args: { brief: "review" } });
  journal.observe({
    ...fact,
    seq: 3,
    fact: "turn.started",
    factId: "started",
    payload: { id: args.id, turnId: "original", generation: 1 },
  });
  return journal;
}

const turn = {
  application: "reply",
  turnId: "original",
  generation: 1,
  outcome: "completed",
  result: { answer: "accepted", assisted: false, steerActor: "model", checkpoint: "not-proven" },
};

test("steering keeps the native reply but participant fields cannot invent or erase provenance", () => {
  const journal = promptRecording();
  const steered = { ...turn, lastSteer: { action: "guide", actor: "operator" } };
  journal.observe({ ...fact, payload: { id: args.id, receipt: steered } });
  const result = journal.evidence.confirmed(transport);
  expect(result?.outcome).toBe("turn.completed");
  expect(result?.fields).toEqual({
    answer: "accepted",
    turnId: "original",
    turnOutcome: "completed",
    assisted: true,
    steerActor: "operator",
    steerAction: "guide",
  });
});

test("an unrelated turn, generation or generic receipt cannot become a conversational verdict", () => {
  const forged = { ...receipt, request: payloadOf(promptRecording().evidence.request).request };
  for (const invalid of [{ ...turn, generation: 2 }, { ...turn, turnId: "foreign" }, forged]) {
    const journal = promptRecording();
    expect(() => journal.observe({ ...fact, payload: { id: args.id, receipt: invalid } })).toThrow("Conflicting");
    expect(journal.evidence.confirmed(transport)).toBeUndefined();
  }
});

test("closed transport without the matching application is unresolved, even with a later operation's proof", () => {
  const journal = recording();
  journal.observe({ ...fact, payload: { ...fact.payload, id: "other" } });
  journal.observe({ ...envelope, seq: 5, kind: "closed", code: 0, isSealed: true });
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
});
