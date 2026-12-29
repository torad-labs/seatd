import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { compileReactions, type EvidencePort } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { PROCESS_EVENTS_CAPABILITY } from "@seatd/protocol/process-events";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { admission, objective, rules, run } from "../composition/_inspection.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { ServicePool } from "./service-pool.service.ts";
import { pollDaemonStreamBatch } from "./stream-observer.adapter.ts";

const capability = cap.stream("worker", { source: "process-events", events: ["exited"] });
const service = cap.service("inference", {
  mode: "shared-service",
  revision: "r1",
  capacity: 1,
  queue: 1,
  actions: ["predict"],
});
const timeoutMs = 5000;
const started = { kind: "started", pid: 2, parent: 1, at: 1, command: "worker", workDir: null };
const exited = { kind: "exited", pid: 2, at: 2, signal: null, code: 0 };
const windowSize = 8;
const burstSize: number = windowSize + 1;

type StreamEvent = typeof started | typeof exited;

function eventDaemon(root: string, events: StreamEvent[], current: () => string): Disposable {
  return standIn(root, [PROCESS_EVENTS_CAPABILITY], {
    undefined: (args: JsonObject): JsonObject => {
      const watch = current();
      let offset = 0;
      if (args.watch === watch && typeof args.after === "number") {
        offset = args.after;
      }
      return {
        ok: true,
        result: { watch, next: events.length, there: 1, coverage: "complete", events: events.slice(offset) },
      };
    },
  });
}

test("filtered pages advance raw positions; a watch reset invalidates the remaining evidence", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const journal = reactions(db);
  const requires = ["first", "gap", "last"].map((id) => ({
    id,
    producer: capability.id,
    generation: 1,
    after: [],
  }));
  const goal = { ...objective, requires };
  journal.admit(
    { ...admission, objective: goal, plan: compileReactions("inspection", rules, { objective: goal }) },
    1,
  );
  let watch = "first";
  const events = [started, exited];
  using _daemon = eventDaemon(dir.path, events, () => watch);
  const limit = { deadline: Date.now() + timeoutMs, signal: new AbortController().signal };
  const options = { run, capability, store, limit, shouldAutoSaveCursor: false };
  const skipped = await pollDaemonStreamBatch(dir.path, { ...options, maxEvents: 1 });
  expect(skipped.observations).toEqual([]);
  expect(store.readStreamCursor(run, capability.id)).toBeUndefined();
  const capture = { journal, subject: admission.input, at: 2 };
  expect(store.commitStreamBatch(run, { ...capture, ...skipped })).toBe(0);
  expect(store.readStreamCursor(run, capability.id)?.cursor).toBe(1);
  const selected = await pollDaemonStreamBatch(dir.path, options);
  expect(selected.observations).toMatchObject([{ kind: "event", eventKind: "exited", cursor: 2 }]);
  expect(store.commitStreamBatch(run, { ...capture, ...selected })).toBe(1);
  expect(store.commitStreamBatch(run, { ...capture, ...selected })).toBe(0);
  watch = "second";
  const reset = await pollDaemonStreamBatch(dir.path, options);
  expect(store.commitStreamBatch(run, { ...capture, ...reset })).toBe(1);
  expect(store.readStreamCursor(run, capability.id)).toMatchObject({ watch, cursor: 0 });
  expect(journal.read(run).cut).toMatchObject({ phase: "closed", invalidated: "withdrawn" });
  expect(journal.history(run).entries.at(-1)?.input).toMatchObject({
    kind: "invalidate",
    gap: expect.stringContaining("watch reset"),
  });
  expect(journal.read(run).cut.frontier?.mailbox.map(({ fact }) => fact)).toMatchObject([
    { id: "first", sequence: 1, isPositive: true },
  ]);
});

test("a daemon that hears no processes withdraws the evidence and leaves no position", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const journal = reactions(db);
  const requires = [{ id: "ended", producer: capability.id, generation: 1, after: [] }];
  const goal = { ...objective, requires };
  journal.admit(
    { ...admission, objective: goal, plan: compileReactions("inspection", rules, { objective: goal }) },
    1,
  );
  using _daemon = standIn(dir.path, [PROCESS_EVENTS_CAPABILITY], {
    undefined: () => ({ ok: true, result: { watch: "", next: 0, there: 0, coverage: "none", events: [] } }),
  });
  const limit = { deadline: Date.now() + timeoutMs, signal: new AbortController().signal };
  const batch = await pollDaemonStreamBatch(dir.path, { run, capability, store, limit });
  store.commitStreamBatch(run, { journal, subject: admission.input, at: 2, ...batch });
  expect(journal.read(run).cut).toMatchObject({ phase: "closed", invalidated: "withdrawn" });
  expect(journal.history(run).entries.at(-1)?.input).toMatchObject({
    gap: expect.stringContaining("no processes"),
  });
  expect(store.readStreamCursor(run, capability.id)).toBeUndefined();
});

const gate: EvidencePort = { id: "prediction", producer: service.id, generation: 1, after: [] };
const ports: EvidencePort[] = Array.from({ length: burstSize }, (_, index) => ({
  id: `slot${index}`,
  producer: capability.id,
  generation: 1,
  after: [gate.id],
}));

function admitBurst(journal: ReturnType<typeof reactions>): StreamEvent[] {
  const goal = { ...objective, requires: [gate, ...ports] };
  journal.admit(
    { ...admission, objective: goal, plan: compileReactions("inspection", rules, { objective: goal }) },
    1,
  );
  return [started, ...ports.map((_, index) => ({ ...exited, pid: index + 2 }))];
}

function pendingInference(
  journal: ReturnType<typeof reactions>,
  pool: ServicePool,
): {
  resolve(value: string): void;
  ready: Promise<void>;
} {
  const inference = Promise.withResolvers<string>();
  const ready = inference.promise.then((reference) => {
    const fact = {
      id: gate.id,
      producer: gate.producer,
      generation: gate.generation,
      sequence: 1,
      subject: admission.input,
      version: admission.version,
      isPositive: true,
      reference,
    };
    journal.capture(run, { at: 2, input: { kind: "observe", fact } });
    pool.release(service.id, run);
  });
  return { resolve: inference.resolve, ready };
}

test("slow inference bounds queued work and a mandatory burst resumes at the uncommitted suffix", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const pool = new ServicePool(store);
  const journal = reactions(db);
  const events = admitBurst(journal);
  using _daemon = eventDaemon(dir.path, events, () => "burst");
  const limit = { deadline: Date.now() + timeoutMs, signal: new AbortController().signal };
  const options = { run, capability, store, limit, shouldAutoSaveCursor: false };
  const capture = { journal, subject: admission.input, at: 2 };
  await pool.acquire(run, service, limit);
  const inference = pendingInference(journal, pool);
  const cancel = new AbortController();
  const queued = pool.acquire("queued", service, { ...limit, signal: cancel.signal });
  await expect(pool.acquire("overflow", service, limit)).rejects.toThrow("queue (1) full");
  const burst = await pollDaemonStreamBatch(dir.path, options);
  expect(store.commitStreamBatch(run, { ...capture, ...burst })).toBe(windowSize);
  expect(store.readStreamCursor(run, capability.id)?.cursor).toBe(windowSize + 1);
  expect(journal.read(run).cut.frontier?.mailbox).toHaveLength(windowSize);
  const reduce = { at: 2, input: { kind: "reduce" } } as const;
  expect(() => journal.commit(run, windowSize, reduce)).toThrow("No ready evidence");
  cancel.abort(new Error("withdrawn"));
  await expect(queued).rejects.toThrow("withdrawn");
  expect(pool.activeRuns(service.id)).toEqual([run]);
  const next = pool.acquire("next", service, limit);
  inference.resolve("decision");
  await inference.ready;
  await next;
  expect(pool.activeRuns(service.id)).toEqual(["next"]);
  pool.release(service.id, "next");
  journal.commit(run, journal.read(run).revision, reduce);
  const suffix = await pollDaemonStreamBatch(dir.path, options);
  expect(suffix.observations).toHaveLength(1);
  expect(store.commitStreamBatch(run, { ...capture, ...suffix })).toBe(0);
  journal.commit(run, journal.read(run).revision, reduce);
  expect(store.commitStreamBatch(run, { ...capture, ...suffix })).toBe(1);
  expect(store.readStreamCursor(run, capability.id)?.cursor).toBe(events.length);
  for (const _port of ports.slice(1)) {
    journal.commit(run, journal.read(run).revision, reduce);
  }
  const { cut } = journal.read(run);
  expect(cut.phase).toBe("pending");
  expect(cut.frontier?.consumed.map(({ fact }) => fact.id)).toEqual([gate, ...ports].map(({ id }) => id));
  expect(journal.cursors(run).sources).toContainEqual({
    producer: capability.id,
    generation: 1,
    received: burstSize,
    consumed: burstSize,
  });
});
