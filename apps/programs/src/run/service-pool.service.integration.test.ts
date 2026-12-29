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
const timerSettleMs = 20;

test("retiring a provider fences active work but preserves FIFO and drops only the withdrawn client", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const deadline = Date.now() + waitMs;
  const options = { deadline, signal: new AbortController().signal };
  const active = await pool.acquire("original", service, options);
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

test("an idle owner reacquires its admitted ticket behind new work", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const options = { deadline: Date.now() + waitMs, signal: new AbortController().signal };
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
  pool.release(service.id, owner);
  expect((await resume).ticketId).toBe(idle.ticketId);
  await expect(pool.acquire("idle", service, { ...options, resume: fresh.ticketId })).rejects.toThrow(
    "ticket changed",
  );
});

test("a queued client waits for a deadline further away than one timer can count", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const options = { deadline: Date.now() + longestTimerMs + waitMs, signal: new AbortController().signal };
  await pool.acquire("first", service, options);
  const queued = pool.acquire("second", service, options);
  await Bun.sleep(timerSettleMs);
  expect(rows.listServiceTickets(service.id).map((row) => row.state)).toEqual(["active", "queued"]);
  pool.release(service.id, "first");
  expect(pool.isTicketActive(service.id, "second", (await queued).ticketId)).toBe(true);
});
