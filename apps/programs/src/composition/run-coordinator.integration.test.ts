import { expect, jest, test } from "bun:test";
import { compileReactions, type Ticket } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import type { Live } from "../run/endpoint.adapter.ts";
import { payloadOf } from "../run/endpoint-evidence.policy.ts";
import { LEASE_RENEW_INTERVAL_MS } from "../run/lease-fence.adapter.ts";
import { matchesReceipt } from "../run/proposal-issue.policy.ts";
import { advance, initial, type Request, replay } from "../run/reactions.policy.ts";
import { admission, binding, objective, rules } from "./_inspection.ts";
import { runCoordinator } from "./run-coordinator.ts";
import { startRenewal } from "./run-timers.ts";

const id = "batch:documents:one";
const ticket = { id: "slot", provider: "index", client: "one", revision: "r1" };
const plan = compileReactions("inspection", rules, {
  objective: {
    ...objective,
    endpoint: {
      template: { id: "worker", adapter: "test", argv: ["worker"], cwd: "/tmp", workspace: "shared" },
      catalog: { adapter: "test", revision: "v1" },
      actions: ["inspect"],
      cleanupMs: 5000,
    },
  },
});
const row: Lifetime = { run: id, key: "key", subject: "document", started: 1, plan, ticket };
const live: Live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };

function issue(service?: Ticket): Request {
  const input = { ...admission, plan, objective: plan.objective, ...(service && { ticket: service }) };
  const { request } = advance(input, initial(input, 1), { seq: 1, at: 1, input: { kind: "reduce" } });
  if (!request) {
    throw new Error("Expected a committed request");
  }
  return request;
}

test("service identity changes the fingerprint without changing ordinary endpoint bytes", () => {
  const plain = issue();
  expect(plain.fingerprint).toBe(Bun.CryptoHasher.hash("sha256", plain.payload, "hex"));
  expect(plain).not.toHaveProperty("ticket");
  const receipt = { application: "proof", request: plain, outcome: "check.passed" };
  expect(matchesReceipt(plain, receipt)).toBe(true);
  expect(matchesReceipt(plain, { ...receipt, served: ticket.revision })).toBe(false);
  const request = issue(ticket);
  expect(request.fingerprint).not.toBe(plain.fingerprint);
  expect(request.fingerprint).not.toBe(issue({ ...ticket, client: "two" }).fingerprint);
  expect(JSON.stringify(payloadOf(request).request)).toBe(JSON.stringify(request));
  expect(() => issue({ ...ticket, revision: "" })).toThrow("service ticket");
});

test("the journal and replay require the original client's request and served revision", () => {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  new Endpoints(store).bind(row, live, journal);
  const request = journal.commit(id, 0, { at: 1, input: { kind: "reduce" } })?.request;
  if (!request) {
    throw new Error("Missing request");
  }
  expect(request.ticket).toEqual(ticket);
  journal.commit(id, 1, { at: 1, input: { kind: "dispatch", binding } });
  const receipt = { application: "proof", request, outcome: "check.passed" };
  const proof = { ...receipt, served: ticket.revision };
  const other = { ...request, ticket: { ...ticket, client: "two" } };
  for (const invalid of [receipt, { ...proof, served: "r2" }, { ...proof, request: other }]) {
    expect(() => journal.commit(id, 2, { at: 1, input: { kind: "receipt", receipt: invalid } })).toThrow(
      "Conflicting",
    );
  }
  journal.commit(id, 2, { at: 1, input: { kind: "receipt", receipt: proof } });
  const receiptRevision = 3;
  expect(journal.read(id).revision).toBe(receiptRevision);
  const closed = journal.commit(id, receiptRevision, { at: 1, input: { kind: "reduce" } });
  const history = journal.history(id);
  expect(closed).toEqual(replay(history));
  const entries = history.entries.map((entry) => {
    if (entry.input.kind === "receipt") {
      return { ...entry, input: { ...entry.input, receipt } };
    }
    return entry;
  });
  expect(() => replay({ ...history, entries })).toThrow("Conflicting");
});

function host(signal: AbortSignal): Parameters<typeof runCoordinator>[2] {
  return {
    signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  };
}

test("shutdown during cleanup leaves the cancelled ticket for scheduler recovery", async () => {
  using dir = replayDirectory();
  const abort = new AbortController();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    release: ({ bundle = "" }: JsonObject) => {
      abort.abort();
      return { ok: true, result: { bundle, ids: ["slot"], released: true } };
    },
  });
  const path = `${dir.path}/workflows.sqlite`;
  const cancel = { action: "cancel", id };
  {
    using store = new WorkflowStore(path);
    const managed = runCoordinator(store, dir.path, host(abort.signal));
    const rows = new Endpoints(store);
    rows.save(row);
    await expect(managed.submit(cancel)).rejects.toThrow();
    expect(rows.read(id)).toMatchObject({ cancelled: true, ticket });
    expect(rows.read(id)?.settled).toBeUndefined();
    expect(() => managed.submit(cancel)).toThrow();
  }
  using store = new WorkflowStore(path);
  const managed = runCoordinator(store, dir.path, host(new AbortController().signal));
  const run = { action: "run", id, plan, subject: row.subject };
  expect(() => managed.submit(run)).toThrow("Conflicting");
  expect(() => managed.submit({ ...run, ticket: { ...ticket, revision: "r2" } })).toThrow("Conflicting");
  const result = await managed.submit({ ...run, ticket });
  expect(result).toMatchObject({ cancelled: true });
  expect(new Endpoints(store).read(id)?.settled).toBe(true);
  expect(await managed.submit(cancel)).toEqual(result);
});

test("live snapshot damage stops only that renewal without overwriting evidence", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  using store = new WorkflowStore(path);
  const journal = reactions(store);
  const rows = new Endpoints(store);
  rows.bind(row, live, journal);
  const failures: string[] = [];
  const renewals = new Map<string, ReturnType<typeof setInterval>>();
  using resources = new DisposableStack();
  resources.defer(() => {
    for (const timer of renewals.values()) {
      clearInterval(timer);
    }
  });
  const ctx = {
    journal,
    rows,
    renewals,
    root: dir.path,
    timers: new Map(),
    active: new Map(),
    host: {
      signal: new AbortController().signal,
      failed(error: unknown): void {
        failures.push(String(error));
      },
    },
    wake: (): never => {
      throw new Error("Unexpected reactivation");
    },
  };
  jest.useFakeTimers();
  resources.defer(() => {
    jest.useRealTimers();
  });
  startRenewal(ctx, id);
  startRenewal(ctx, "other");
  // The writer remains open when a different process damages the live row.
  const damage = Bun.spawnSync([
    process.execPath,
    "-e",
    `import { Database } from "bun:sqlite";
     using db = new Database(Bun.argv[1]);
     db.run("UPDATE reaction_runs SET snapshot='broken' WHERE run=?", [Bun.argv[2]]);`,
    path,
    id,
  ]);
  expect(damage.exitCode).toBe(0);
  jest.advanceTimersByTime(LEASE_RENEW_INTERVAL_MS);
  expect([...renewals.keys()]).toEqual(["other"]);
  expect(failures.join()).toContain(id);
  expect(rows.read(id)?.fault).toBeUndefined();
  expect(store.db.query("SELECT snapshot FROM reaction_runs WHERE run=?").get(id)).toEqual({
    snapshot: "broken",
  });
});
