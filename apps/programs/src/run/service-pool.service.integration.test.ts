import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { ServicePool } from "./service-pool.service.ts";

const capacity = 1;
const service = cap.service("build", {
  mode: "shared-service",
  revision: "r1",
  capacity,
  queue: 2,
  actions: ["compile"],
});
const waitMs = 5000;
const longestTimerMs = 2_147_483_647;

test("retiring a provider fences active work but preserves FIFO and drops only the withdrawn client", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const deadline = Date.now() + waitMs;
  const options = { deadline, signal: new AbortController().signal };
  const active = await pool.acquire("original", service, options);
  const withdrawn = AbortSignal.abort(new Error("already withdrew"));
  await expect(pool.acquire("late", service, { deadline, signal: withdrawn })).rejects.toThrow(
    "already withdrew",
  );
  const stop = new AbortController();
  const leaving = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe",
  });
  const queued = pool.acquire(String(leaving.pid), service, { deadline, signal: stop.signal });
  const next = pool.acquire("next", service, options);
  expect(rows.listServiceTickets(service.id).map((row) => row.state)).toEqual(["active", "queued", "queued"]);
  await leaving.stdin.end();
  expect(await leaving.exited).toBe(0);
  stop.abort(new Error("withdrew"));
  await expect(queued).rejects.toThrow("withdrew");
  expect(pool.isTicketActive(service.id, "original", active.ticketId)).toBe(true);
  const last = pool.acquire("last", service, options);
  const incomingCapacity = 2;
  pool.retireGeneration(service.id, incomingCapacity);
  await expect(pool.acquire("wider", { ...service, capacity: incomingCapacity }, options)).rejects.toThrow(
    "capacity conflicts",
  );
  const current = await next;
  expect(pool.isTicketActive(service.id, "original", active.ticketId)).toBe(false);
  expect(rows.listServiceTickets(service.id)).toMatchObject([
    { run: "next", state: "active", ticketId: current.ticketId },
    { run: "last", state: "queued" },
  ]);
  pool.release(service.id, "next");
  expect(pool.isTicketActive(service.id, "last", (await last).ticketId)).toBe(true);
  pool.release(service.id, "last");
  expect(rows.listServiceTickets(service.id)).toEqual([]);
});

test("an idle owner reacquires its admitted ticket behind new work, however far off its deadline", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const options = { deadline: Date.now() + longestTimerMs + waitMs, signal: new AbortController().signal };
  const idle = await pool.acquire("idle", service, options);
  pool.retireGeneration(service.id, capacity);
  const worker = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
  const owner = String(worker.pid);
  const fresh = await pool.acquire(owner, service, options);
  const resume = pool.acquire("idle", service, { ...options, resume: idle.ticketId });
  expect(pool.activeRuns(service.id)).toEqual([owner]);
  expect(fresh.ticketId).not.toBe(idle.ticketId);
  await worker.stdin.end();
  expect(await worker.exited).toBe(0);
  expect(rows.listServiceTickets(service.id).map((row) => row.state)).toEqual(["active", "queued"]);
  pool.release(service.id, owner);
  expect((await resume).ticketId).toBe(idle.ticketId);
  await expect(pool.acquire("idle", service, { ...options, resume: fresh.ticketId })).rejects.toThrow(
    "ticket changed",
  );
});

test("per-request leases drain active revisions in FIFO order while active run leases reject incompatible revisions", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const options = { deadline: Date.now() + waitMs, signal: new AbortController().signal };
  const twoSlotV1 = cap.service("gpu", {
    mode: "shared-service",
    lease: "request",
    revision: "v1",
    capacity: 2,
    queue: 2,
    actions: ["step"],
  });
  const twoSlotV2 = { ...twoSlotV1, revision: "v2" };

  const worker = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
  const owner = String(worker.pid);
  const first = await pool.acquire(owner, twoSlotV1, options);
  expect(first.revision).toBe("v1");
  expect(pool.canDrainToRevision("gpu", twoSlotV2)).toBe(true);

  const pendingV2 = pool.acquire("run-b", twoSlotV2, options);
  const pendingTrailingV1 = pool.acquire("run-c", twoSlotV1, options);
  expect(rows.listServiceTickets("gpu").map((entry) => [entry.run, entry.state, entry.revision])).toEqual([
    [owner, "active", "v1"],
    ["run-b", "queued", "v2"],
    ["run-c", "queued", "v1"],
  ]);

  await worker.stdin.end();
  expect(await worker.exited).toBe(0);
  pool.release("gpu", owner, twoSlotV1.capacity);
  const promotedV2 = await pendingV2;
  expect(promotedV2.revision).toBe("v2");
  expect(rows.listServiceTickets("gpu").map((entry) => [entry.run, entry.state])).toEqual([
    ["run-b", "active"],
    ["run-c", "queued"],
  ]);

  pool.release("gpu", "run-b", twoSlotV2.capacity);
  const promotedV1 = await pendingTrailingV1;
  expect(promotedV1.revision).toBe("v1");
  pool.release("gpu", "run-c", twoSlotV1.capacity);

  const runLeasedV1 = { ...twoSlotV1, lease: "run" as const };
  await pool.acquire("holder", runLeasedV1, options);
  expect(pool.canDrainToRevision("gpu", twoSlotV2)).toBe(false);
  await expect(pool.acquire("challenger", twoSlotV2, options)).rejects.toThrow("different admission policy");
  pool.release("gpu", "holder", runLeasedV1.capacity);
});
