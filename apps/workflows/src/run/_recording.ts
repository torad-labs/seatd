import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { catalogOf } from "./endpoint-catalog.policy.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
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

export {
  action,
  applied,
  args,
  catalog,
  endpoint,
  envelope,
  fact,
  launch,
  receipt,
  recording,
  request,
  transport,
};
