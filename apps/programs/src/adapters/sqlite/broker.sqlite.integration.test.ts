import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  confinedEndpoint,
} from "@seatd/program/reactions";
import { ECHO } from "../../run/_guest.ts";
import { capLaunchKey, projectContractReceipt } from "../../run/cluster-order.policy.ts";
import type { Live } from "../../run/endpoint.adapter.ts";
import { payloadOf } from "../../run/endpoint-evidence.policy.ts";
import type { CapabilityLive } from "../../run/lifetime.types.ts";
import type { Binding, CommitOptions, Request } from "../../run/reactions.policy.ts";
import { Broker } from "./broker.sqlite.ts";
import { Endpoints, type Lifetime } from "./endpoints.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const endpoint = confinedEndpoint({ id: "echo", bytes: ECHO, cleanupMs: 500 });
const objective: CheckObjective = { action: "transform", timeoutMs: 60_000, endpoint };
const plan = compileReactions(
  "mirror",
  [
    { id: "begin", when: "program.started", intent: "transform" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ],
  { objective },
);
const run = "document";
const seatLength = 16;
const seat = "echo".padEnd(seatLength, "a");
const key = `${seat}-launch`;
const binding = {
  launch: "launch",
  realm: { run: "lineage", id: "realm", revision: 1 },
  child: "child",
  generation: 1,
};
const live: Live = { binding, source: "stream", child: 1, attempt: 1, episode: "one", seat };

interface Prepared {
  broker: Broker;
  rows: Endpoints;
  journal: ReturnType<typeof reactions>;
  row: Lifetime;
}

interface Dispatch extends Prepared {
  delivery: { id: string; request: Request };
  send(): void;
}

function prepare(store: WorkflowStore, started = Date.now()): Prepared {
  const broker = new Broker(store.db);
  const rows = new Endpoints(store);
  const journal = reactions(store);
  const row: Lifetime = { run, key, subject: "document body", started, plan };
  rows.save(row);
  return { broker, rows, journal, row };
}

function dispatch(store: WorkflowStore, started = Date.now()): Dispatch {
  const context = prepare(store, started);
  const { rows, journal, row } = context;
  rows.bind(row, live, journal);
  const request = journal.commit(run, 0, { input: { kind: "reduce" }, at: started })?.request;
  if (!request) {
    throw new Error("Missing request");
  }
  const delivery = { id: payloadOf(request).id, request };
  function send(): void {
    journal.commit(run, 1, { input: { kind: "dispatch", binding }, at: started });
  }
  return { ...context, delivery, send };
}

test("the module is pinned before launch but a queued cancellation permanently fences delivery", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, row, journal, rows } = prepare(store);
  expect(endpoint.confinement).toEqual(broker.pin(key));
  expect(() => broker.pin("other")).toThrow();
  store.db.transaction(() => broker.revoke(key)).immediate();
  rows.bind(row, live, journal);
  const reopened = new Broker(store.db);
  expect(() => reopened.pin(key)).toThrow();
  expect(reopened.status(run)).toMatchObject({ state: "revoked" });
});

test("only the exact dispatched request can commit, and the original proof survives retirement", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send, journal } = dispatch(store);
  const { request, id } = delivery;
  const foreign = { ...request, binding: { ...binding, realm: { ...binding.realm, revision: 2 } } };
  expect(() => broker.claim(key, delivery)).toThrow();
  send();
  expect(() => broker.claim("other", delivery)).toThrow();
  expect(() => broker.claim(key, { id: "other", request })).toThrow();
  expect(() => broker.claim(key, { id, request: foreign })).toThrow();
  expect(() => broker.claim(key, { id, request: { ...request, payload: "{}" } })).toThrow();
  expect(() => broker.complete(key, delivery, "early")).toThrow();
  expect(broker.claim(key, delivery)).toBeUndefined();
  const reopened = new Broker(store.db);
  expect(() => reopened.claim(key, delivery)).toThrow("Uncertain");
  expect(() => reopened.complete(key, delivery, "other")).toThrow();
  const overLimit = 2049;
  expect(() => broker.complete(key, delivery, "é".repeat(overLimit))).toThrow();
  expect(broker.artifact(run)).toBeUndefined();
  const content = "untrusted\0output";
  const receipt = broker.complete(key, delivery, content);
  expect(receipt).toEqual({ request, application: `artifact:${id}`, outcome: "check.passed" });
  expect(() => broker.complete(key, delivery, "replacement")).toThrow();
  const { revision } = journal.read(run);
  journal.commit(run, revision, { input: { kind: "receipt", receipt }, at: Date.now() });
  broker.revoke(key);
  expect(reopened.claim(key, delivery)).toEqual(receipt);
  expect(() => reopened.claim(key, { id, request: foreign })).toThrow();
  expect(() => reopened.claim("other", delivery)).toThrow();
  expect(reopened.artifact(run)).toEqual({
    id,
    content,
    digest: Bun.CryptoHasher.hash("sha256", content, "hex"),
  });
  expect(reopened.status(run)).toEqual({ state: "committed", revoked: 1 });
});

test("revocation quarantines an interrupted operation and rejects late or repeated writes", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send } = dispatch(store);
  send();
  broker.claim(key, delivery);
  const coordinator = new Broker(store.db);
  coordinator.revoke(key);
  coordinator.revoke(key);
  expect(() => broker.complete(key, delivery, "late")).toThrow();
  expect(() => broker.claim(key, delivery)).toThrow("Uncertain");
  expect(coordinator.artifact(run)).toBeUndefined();
  expect(coordinator.status(run)).toEqual({ state: "quarantined", revoked: 1 });
});

test("a changed assignment cannot complete a claim from an earlier attempt", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send, rows, row } = dispatch(store);
  send();
  broker.claim(key, delivery);
  rows.save({ ...row, live: { ...live, attempt: live.attempt + 1 } });
  expect(() => broker.complete(key, delivery, "late")).toThrow();
  expect(broker.artifact(run)).toBeUndefined();
});

test("cancellation closes the sent cut even before the receiver is retired", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send, journal, rows, row } = dispatch(store);
  send();
  broker.claim(key, delivery);
  rows.cancel({ ...row, live }, journal);
  expect(() => broker.complete(key, delivery, "late")).toThrow();
  expect(broker.artifact(run)).toBeUndefined();
});

test("a durable sent request is not a grant beyond its deadline", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send } = dispatch(store, 1);
  send();
  expect(() => broker.claim(key, delivery)).toThrow();
  expect(broker.artifact(run)).toBeUndefined();
});

test("recovery rechecks a claim committed during lookup before closing the operation as unknown", () => {
  using store = new WorkflowStore(":memory:");
  const { broker, delivery, send } = dispatch(store);
  send();
  broker.claim(key, delivery);
  const resumed = reactions(store);
  const { revision } = resumed.read(run);
  expect(new Broker(store.db).proof(key, delivery.request)).toBeUndefined();
  const receipt = broker.complete(key, delivery, "stored");
  const recovered = resumed.commit(run, revision, { input: { kind: "unknown" }, at: Date.now() });
  expect(recovered).toMatchObject({ phase: "answered", receipt });
  expect(resumed.history(run).entries.at(-1)?.input).toEqual({ kind: "receipt", receipt });
  expect(resumed.commit(run, revision, { input: { kind: "unknown" }, at: Date.now() })).toBeUndefined();
});

const members = ["first", "text.second"];
const caps = members.map((id) => cap.endpoint(id, { kind: "transform-wasm", mode: "exclusive", endpoint }));
const pair = compileProgram(
  program({
    name: "pair",
    caps,
    initial: {},
    rules: [
      on({ id: "begin", when: "program.started" }, ({ request }) => request("first.transform", {})),
      on({ id: "next", when: "converted" }, ({ request }) => request("text.second.transform", {})),
      on({ id: "done", when: "finished" }, ({ stop }) => stop("success")),
    ],
  }),
  {
    action: "first.transform",
    timeoutMs: 60_000,
    caps,
    contract: spec({
      scope: "pair",
      limit: 2,
      proof: "finished",
      effects: {
        "first.transform": { cap: "first", input: {}, outcomes: { converted: {} } },
        "text.second.transform": { cap: "text.second", input: {}, outcomes: { finished: {} } },
      },
    }),
  },
);

function bindingOf(id: string): Binding {
  return { ...binding, launch: capLaunchKey(key, id), realm: { ...binding.realm, id } };
}

test("each confined capability of a run transforms once, under its own key and declared outcome", () => {
  using store = new WorkflowStore(":memory:");
  const broker = new Broker(store.db);
  const journal = reactions(store);
  const row: Lifetime = { run, key, subject: "document body", started: Date.now(), plan: pair };
  const lives = members.map((id): [string, CapabilityLive] => {
    const own = capLaunchKey(key, id);
    return [id, { ...live, kind: "transform-wasm", binding: bindingOf(id), seat: own.slice(0, seatLength) }];
  });
  new Endpoints(store).bindCluster(
    row,
    { primary: live, capLives: Object.fromEntries(lives), leaseBindings: {} },
    journal,
  );

  function commit(input: CommitOptions["input"]): Request | undefined {
    return journal.commit(run, journal.read(run).revision, { input, at: Date.now() })?.request;
  }
  for (const [index, id] of members.entries()) {
    const own = capLaunchKey(key, id);
    const request = commit({ kind: "reduce" });
    if (!request) {
      throw new Error("Missing request");
    }
    commit({ kind: "dispatch", binding });
    const sent = { ...request, binding: bindingOf(id) };
    const delivery = { id: payloadOf(sent).id, request: sent };
    const other = capLaunchKey(key, members[1 - index] ?? "");
    expect(broker.pin(own)).toEqual(endpoint.confinement);
    expect(() => broker.claim(key, delivery)).toThrow();
    expect(() => broker.claim(other, delivery)).toThrow();
    expect(broker.claim(own, delivery)).toBeUndefined();
    const receipt = broker.complete(own, delivery, `${id} output`);
    expect(broker.claim(own, delivery)).toEqual(receipt);
    commit({ kind: "receipt", receipt: projectContractReceipt(row, request, receipt) });
  }
  commit({ kind: "reduce" });
  expect(journal.read(run).cut).toMatchObject({ phase: "closed", disposition: "success" });
  expect(broker.artifacts(run).map(({ content }) => content)).toEqual(["first output", "text.second output"]);
});

test("a store that allowed one confined operation for each run keeps it and takes more", () => {
  using store = new WorkflowStore(":memory:");
  const artifact = { id: "old", content: "kept", digest: "digest" };
  store.db.run(`CREATE TABLE broker_operations(
    id TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, launch_key TEXT NOT NULL UNIQUE,
    issuer TEXT NOT NULL, grant_digest TEXT NOT NULL, request TEXT NOT NULL,
    artifact TEXT, receipt TEXT, CHECK ((artifact IS NULL) = (receipt IS NULL)))`);
  const insert = "INSERT INTO broker_operations VALUES (?,?,?,'issuer','grant','{}',?,'{}')";
  store.db.run(insert, ["old", run, "one", JSON.stringify(artifact)]);
  const broker = new Broker(store.db);
  expect(broker.artifacts(run)).toEqual([artifact]);
  store.db.run(insert, ["new", run, "two", JSON.stringify({ ...artifact, id: "new" })]);
  expect(new Broker(store.db).artifacts(run).map(({ id }) => id)).toEqual(["old", "new"]);
});

const K3_DEADLINE_MS = 60_000;
const K3_MAX_BYTES = 65_536;
const LARGE_BODY_BYTES = 8192;

test("K3 bound grants commit structured JSON/file artifacts over 4 KiB and replay idempotently", () => {
  using store = new WorkflowStore(":memory:");
  const broker = new Broker(store.db);
  const k3Binding = {
    run: "k3-run-1",
    realm: "realm-builder-1",
    launchKey: "k3-launch-key-1",
    epoch: 1,
    action: "build.proposal",
    operationId: "op-k3-1",
    deadlineMs: Date.now() + K3_DEADLINE_MS,
    maxArtifactBytes: K3_MAX_BYTES,
  };
  broker.registerGrant(k3Binding);
  expect(broker.boundStatus(k3Binding.launchKey)).toEqual({ state: "pending", isRevoked: false });
  expect(() => broker.claimBound({ ...k3Binding, realm: "other-realm" })).toThrow();
  expect(() => broker.claimBound({ ...k3Binding, epoch: 2 })).toThrow();
  expect(broker.claimBound(k3Binding)).toBeUndefined();
  expect(broker.boundStatus(k3Binding.launchKey)).toEqual({ state: "claimed", isRevoked: false });

  const reopened = new Broker(store.db);
  expect(() => reopened.claimBound(k3Binding)).toThrow("Uncertain");
  expect(() => broker.completeBound(k3Binding, { kind: "json", content: "{bad" })).toThrow();
  expect(() =>
    broker.completeBound(k3Binding, { kind: "file", content: "x", path: "../escape.txt" }),
  ).toThrow();

  const largePayload = JSON.stringify({ summary: "ok", body: "a".repeat(LARGE_BODY_BYTES) });
  const artifact = broker.completeBound(k3Binding, {
    kind: "json",
    content: largePayload,
    mediaType: "application/json",
    path: "dist/proposal.json",
  });
  expect(artifact).toEqual({
    id: k3Binding.operationId,
    kind: "json",
    content: largePayload,
    digest: Bun.CryptoHasher.hash("sha256", largePayload, "hex"),
    mediaType: "application/json",
    path: "dist/proposal.json",
  });
  expect(reopened.claimBound(k3Binding)).toEqual(artifact);
  expect(reopened.boundArtifact(k3Binding.run, k3Binding.operationId)).toEqual(artifact);
  expect(reopened.boundStatus(k3Binding.launchKey)).toEqual({ state: "committed", isRevoked: false });
});

test("revoking an in-flight K3 bound grant fires hooks immediately and quarantines it", () => {
  using store = new WorkflowStore(":memory:");
  const broker = new Broker(store.db);
  const second = {
    run: "k3-run-2",
    realm: "realm-builder-1",
    launchKey: "k3-launch-key-2",
    epoch: 1,
    action: "build.proposal",
    operationId: "op-k3-2",
    deadlineMs: Date.now() + K3_DEADLINE_MS,
    maxArtifactBytes: K3_MAX_BYTES,
  };
  broker.registerGrant(second);
  let hookCalls = 0;
  broker.onRevoke(second.launchKey, () => {
    hookCalls += 1;
  });
  expect(broker.claimBound(second)).toBeUndefined();
  broker.revokeGrant(second.launchKey);
  expect(hookCalls).toBe(1);
  expect(() => broker.completeBound(second, { kind: "text", content: "late" })).toThrow();
  expect(broker.boundStatus(second.launchKey)).toEqual({ state: "quarantined", isRevoked: true });
});
