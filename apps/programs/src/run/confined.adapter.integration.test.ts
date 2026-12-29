import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { endpoint, members, pair } from "./_confined-pair.ts";
import { capLaunchKey } from "./cluster-order.policy.ts";
import { launchTemplate } from "./confined.adapter.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
import type { CapabilityLive, Live } from "./lifetime.types.ts";
import type { Binding, Request } from "./reactions.policy.ts";

const run = "document";
const key = "run-key";
const subject = "document body";
const seatLength = 16;
const [first, second]: typeof members = members;

function bindingOf(id: string): Binding {
  return { launch: id, realm: { run, id, revision: 1 }, child: id, generation: 1 };
}

function liveOf(id: string): Live {
  const seat = capLaunchKey(key, id).slice(0, seatLength);
  return { binding: bindingOf(id), source: id, child: 1, attempt: 1, episode: "seat_1", seat };
}

/** Binds the pair's run and sends its first request; what the first capability's receiver is then handed. */
function sendFirst(
  store: WorkflowStore,
  rows: Endpoints,
): { readonly id: string; readonly request: Request } {
  const journal = new ReactionStore(store);
  const started = Date.now();
  const primary = liveOf("cluster");
  const capLives = Object.fromEntries(
    members.map((id): [string, CapabilityLive] => [id, { ...liveOf(id), kind: "transform-wasm" }]),
  );
  rows.bindCluster(
    { run, key, subject, started, plan: pair },
    { primary, capLives, leaseBindings: {} },
    journal,
  );
  const committed = journal.commit(run, 0, { input: { kind: "reduce" }, at: started })?.request;
  if (!committed) {
    throw new Error("Missing request");
  }
  journal.commit(run, 1, { input: { kind: "dispatch", binding: primary.binding }, at: started });
  const request = { ...committed, binding: bindingOf(first) };
  return { id: payloadOf(request).id, request };
}

/** Starts a capability's own receiver process, hands it `delivery` and waits for it to end. */
async function received(
  root: string,
  id: string,
  delivery: object,
): Promise<{ readonly code: number; readonly answer: string }> {
  const { argv } = launchTemplate(root, capLaunchKey(key, id), endpoint);
  const receiver = Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  receiver.stdin.write(`${JSON.stringify(delivery)}\n`);
  await receiver.stdin.end();
  const answer = await new Response(receiver.stdout).text();
  return { code: await receiver.exited, answer };
}

test("a confined capability transforms only what is sent to it, and answers with its declared outcome", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const delivery = sendFirst(store, rows);
  const refused = await received(dir.path, second, delivery);
  expect(refused.code).not.toBe(0);
  expect(refused.answer).toBe("");
  expect(rows.broker.artifacts(run)).toEqual([]);
  const { code, answer } = await received(dir.path, first, delivery);
  expect(code).toBe(0);
  expect(JSON.parse(answer.trim().split("\n").at(-1) ?? "")).toEqual({
    id: delivery.id,
    receipt: { request: delivery.request, application: `artifact:${delivery.id}`, outcome: "converted" },
  });
  expect(rows.broker.artifacts(run)).toMatchObject([{ id: delivery.id, content: subject }]);
});

test("a store that allowed one confined operation for each run keeps it and takes more", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const kept = { id: "old", content: "kept", digest: "digest" };
  store.db.run(`CREATE TABLE broker_operations(
    id TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, launch_key TEXT NOT NULL UNIQUE,
    issuer TEXT NOT NULL, grant_digest TEXT NOT NULL, request TEXT NOT NULL,
    artifact TEXT, receipt TEXT, CHECK ((artifact IS NULL) = (receipt IS NULL)))`);
  store.db.run("INSERT INTO broker_operations VALUES ('old',?,'old-key','issuer','grant','{}',?,'{}')", [
    run,
    JSON.stringify(kept),
  ]);
  const rows = new Endpoints(store);
  expect((await received(dir.path, first, sendFirst(store, rows))).code).toBe(0);
  expect(rows.broker.artifacts(run)).toMatchObject([kept, { content: subject }]);
});
