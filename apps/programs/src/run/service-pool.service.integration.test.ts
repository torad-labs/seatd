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

test("retiring a provider fences active work but preserves FIFO and drops only the withdrawn client", async () => {
  using db = new WorkflowStore(":memory:");
  const rows = new Endpoints(db);
  const pool = new ServicePool(rows);
  const deadline = Date.now() + waitMs;
  const options = { deadline, signal: new AbortController().signal };
  const active = await pool.acquire("original", service, options);
  const stop = new AbortController();
  const queued = pool.acquire("leaving", service, { deadline, signal: stop.signal });
  const next = pool.acquire("next", service, options);
  expect(rows.listServiceTickets(service.id).map((row) => row.state)).toEqual(["active", "queued", "queued"]);
  stop.abort(new Error("withdrew"));
  await expect(queued).rejects.toThrow("withdrew");
  expect(pool.isTicketActive(service.id, "original", active.ticketId)).toBe(true);
  pool.retireGeneration(service.id, capacity);
  const current = await next;
  expect(pool.isTicketActive(service.id, "original", active.ticketId)).toBe(false);
  expect(rows.listServiceTickets(service.id)).toMatchObject([
    { run: "next", state: "active", ticketId: current.ticketId },
  ]);
  pool.release(service.id, "next");
  expect(rows.listServiceTickets(service.id)).toEqual([]);
});
