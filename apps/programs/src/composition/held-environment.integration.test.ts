import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { run } from "./_inspection.ts";
import {
  closedWorker,
  heldDaemon,
  SEEN,
  type Seat,
  secondWorker,
  settlementContext,
} from "./_settled-worker.ts";
import { heldBelow } from "./held-below.ts";
import { createHolds, type Holds, heldChoice } from "./held-environment.ts";
import { settleRun } from "./run-settlement.ts";

interface ChangingTool {
  readonly running: Promise<void>;
  seat(): Seat;
  exit(): void;
}

function changingTool(): ChangingTool {
  const running = Promise.withResolvers<void>();
  let current: Seat = { state: "running", episode: "seat_1" };
  return {
    running: running.promise,
    seat(): Seat {
      running.resolve();
      return current;
    },
    exit(): void {
      current = { state: "exited", episode: "seat_1", end: SEEN };
    },
  };
}

interface World {
  readonly holds: Holds;
  readonly second: Lifetime;
  readonly begun: string[];
  /** What the answers say of the first run while it holds the workspace. */
  waiting(): object;
  begin(from: Lifetime): Promise<unknown>;
  first(): Lifetime | undefined;
}

/**
 * A first run that closed with success and whose worker the daemon then refused to release, and a
 * second run admitted for the same workspace.
 */
async function world(store: WorkflowStore, root: string): Promise<World> {
  const ctx = settlementContext(store, root);
  await settleRun(ctx, closedWorker(ctx), Date.now());
  const second = secondWorker(ctx);
  const begun: string[] = [];
  return {
    holds: createHolds(ctx),
    second,
    begun,
    waiting: () => ({
      run,
      workspace: canonicalWorkspace(root).workspacePath,
      reason: expect.stringContaining("release refused"),
    }),
    begin: (from: Lifetime): Promise<unknown> => {
      begun.push(from.run);
      return Promise.resolve({ cut: "closed" });
    },
    first: () => ctx.rows.read(run),
  };
}

/** A run that has ended and that had started the first run as a spawned program. */
function startedBy(store: WorkflowStore, like: Lifetime): Lifetime {
  const parent: Lifetime = { ...like, run: "parent", key: "parent", settled: true, isRetired: true };
  new SpawnedLoopStore(store).register({
    child: run,
    parent: parent.run,
    operation: "spawn",
    kind: "run",
    subject: "record",
    isBatch: false,
    batchJson: null,
    escrow: { actions: 0, children: 0, proposals: 0 },
    wakeScope: "scope",
    wakeKey: "key",
    wakeEvent: "event",
    isWakePending: false,
    deadline: 1,
    state: "settled",
    plan: parent.plan,
  });
  return parent;
}

test("a run that needs a workspace a running tool still holds starts nothing until take stops the tool", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, () => ({ state: "running", episode: "seat_1" }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  const { holds, second, begin, waiting } = at;
  // A request from outside that names no choice is asked.
  expect(await holds.start(second, { ...heldChoice({ onHeld: "ask" }), begin })).toMatchObject({
    id: "second",
    waitingOn: [{ ...waiting(), tools: [{ tool: "worker", seat: "worker", state: "alive" }] }],
  });
  expect(at.begun).toEqual([]);
  expect(holds.waitingOn(second)).toMatchObject([waiting()]);
  expect(at.first()?.isRetired).toBe(false);

  tools.free();
  expect(await holds.start(second, { choice: "take", begin })).toMatchObject({
    cut: "closed",
    took: [waiting()],
  });
  expect(at.begun).toEqual(["second"]);
  expect(at.first()).toMatchObject({ isRetired: true, cleanupFault: { recoveredAt: expect.any(Number) } });
  expect(holds.waitingOn(second)).toEqual([]);
  // A second take finds nothing held and starts the run as any other request does.
  expect(await holds.start(second, { choice: "take", begin })).toEqual({ cut: "closed" });
});

test("a take that cannot stop the tool starts nothing and says why", async () => {
  using dir = replayDirectory();
  using _tools = heldDaemon(dir.path, () => ({ state: "running", episode: "seat_1" }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  expect(await at.holds.start(at.second, { choice: "take", begin: at.begin })).toMatchObject({
    id: "second",
    waitingOn: [{ run, reason: expect.stringContaining("release refused") }],
  });
  expect(at.begun).toEqual([]);
  expect(at.first()?.isRetired).toBe(false);
});

test("a tool the daemon proves gone is cleaned up without a question, and the run says what it took", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, () => ({ state: "exited", episode: "seat_1", end: SEEN }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  expect(await at.holds.start(at.second, { choice: undefined, begin: at.begin })).toMatchObject({
    cut: "closed",
    took: [at.waiting()],
  });
  expect(at.begun).toEqual(["second"]);
  expect(at.first()?.isRetired).toBe(true);
});

test("a run the daemon lost sight of in a crash is not proven gone, so the run asks and says why", async () => {
  using dir = replayDirectory();
  const lost = { reason: "faultTruncated", at: 1, exitCode: null, signal: null } as const;
  using tools = heldDaemon(dir.path, () => ({ state: "exited", episode: "seat_1", end: lost }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  const detail = "seatd lost sight of this run (faultTruncated); its processes may still be running";
  expect(await at.holds.start(at.second, { choice: undefined, begin: at.begin })).toMatchObject({
    waitingOn: [{ run, tools: [{ tool: "worker", state: "unknown", detail }] }],
  });
  expect(at.begun).toEqual([]);
  expect(at.first()?.isRetired).toBe(false);
});

test("a later run of the same seat proves nothing about the tool, so the run asks", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, () => ({ state: "exited", episode: "seat_2", end: SEEN }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  expect(await at.holds.start(at.second, { choice: undefined, begin: at.begin })).toMatchObject({
    waitingOn: [{ run, tools: [{ tool: "worker", state: "unknown" }] }],
  });
  expect(at.begun).toEqual([]);
  expect(at.first()?.isRetired).toBe(false);
});

test("a run started from inside names no choice, waits, and goes on by itself once the tool is gone", async () => {
  using dir = replayDirectory();
  const tool = changingTool();
  using tools = heldDaemon(dir.path, tool.seat);
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  const waiting = at.holds.start(at.second, { ...heldChoice({}), begin: at.begin });
  await tool.running;
  expect(at.begun).toEqual([]);
  tool.exit();
  expect(await waiting).toMatchObject({ cut: "closed", took: [at.waiting()] });
  expect(at.begun).toEqual(["second"]);
});

test("take on the run whose cleanup failed, or on the run that started it, stops its tools", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, () => ({ state: "running", episode: "seat_1" }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  const kept = at.first();
  if (!kept) {
    throw new Error("Missing first run");
  }
  const take = { ...heldChoice({ onHeld: "take" }), begin: at.begin };
  // The tool cannot be stopped yet: the run answers as before, and says what still holds.
  expect(await at.holds.start(kept, take)).toMatchObject({
    cut: "closed",
    waitingOn: [{ run, reason: expect.stringContaining("release refused") }],
  });
  expect(at.first()?.isRetired).toBe(false);

  const parent = startedBy(store, at.second);
  const ctx = { store, rows: new Endpoints(store) };
  expect(heldBelow(ctx, parent.run)).toMatchObject([{ run, cleanupFault: { held: [{ tool: "worker" }] } }]);
  tools.free();
  expect(await at.holds.start(parent, take)).toEqual({ cut: "closed" });
  expect(at.first()).toMatchObject({ isRetired: true, cleanupFault: { recoveredAt: expect.any(Number) } });
  expect(heldBelow(ctx, parent.run)).toEqual([]);
  // A take on the run itself now finds nothing held.
  expect(await at.holds.start(kept, take)).toEqual({ cut: "closed" });
});

test("what a tool held comes free by itself once the daemon saw the tool end, and not before", async () => {
  const tool = changingTool();
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, tool.seat);
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  await at.holds.sweep();
  expect(at.first()?.isRetired).toBe(false);
  expect(at.holds.waitingOn(at.second)).toMatchObject([at.waiting()]);

  tool.exit();
  await at.holds.sweep();
  const freed = at.first();
  expect(freed).toMatchObject({ isRetired: true, cleanupFault: { recoveredAt: expect.any(Number) } });
  expect(at.holds.waitingOn(at.second)).toEqual([]);
  // A later look finds nothing held and changes nothing.
  await at.holds.sweep();
  expect(at.first()).toEqual(freed);
  expect(at.begun).toEqual([]);
});
