import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { run } from "./_inspection.ts";
import { closedWorker, settlementContext, workerIn } from "./_settled-worker.ts";
import { createHolds, type Holds } from "./held-environment.ts";
import { settleRun } from "./run-settlement.ts";

interface Seat {
  state: "running" | "exited";
  episode: string;
  end?: { reason: string; at: number; exitCode: number | null; signal: null };
}

/** The end of a run whose process the daemon saw exit. */
const SEEN = { reason: "natural", at: 1, exitCode: 0, signal: null } as const;

interface World {
  readonly holds: Holds;
  readonly second: Lifetime;
  readonly begun: string[];
  /** What the answers say of the first run while it holds the workspace. */
  waiting(): object;
  begin(from: Lifetime): Promise<unknown>;
  first(): Lifetime | undefined;
}

/** A daemon that refuses to release the worker until `free()`, and says of the worker's seat what `seat` returns. */
function daemon(root: string, seat: () => Seat): Disposable & { free(): void } {
  let isFree = false;
  return Object.assign(
    standIn(root, [...Object.values(MANAGED_CAPABILITY), SEAT_DONE_CAPABILITY], {
      release: ({ bundle = "" }: JsonObject) => {
        if (!isFree) {
          return { ok: false, error: "BACKEND_DENIED", reason: "release refused" };
        }
        return { ok: true, result: { bundle, ids: ["any"], released: true } };
      },
      undefined: () => ({ ok: true, result: { seat: "worker", ...seat() } }),
    }),
    {
      free: (): void => {
        isFree = true;
      },
    },
  );
}

/**
 * A first run that closed with success and whose worker the daemon then refused to release, and a
 * second run admitted for the same workspace.
 */
async function world(store: WorkflowStore, root: string): Promise<World> {
  const ctx = settlementContext(store, root);
  await settleRun(ctx, closedWorker(ctx, root), Date.now());
  const second: Lifetime = {
    run: "second",
    key: "second",
    subject: "record",
    started: 1,
    plan: workerIn(root),
  };
  ctx.rows.save(second);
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

test("a run that needs a workspace a running tool still holds starts nothing until take stops the tool", async () => {
  using dir = replayDirectory();
  using tools = daemon(dir.path, () => ({ state: "running", episode: "seat_1" }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  const { holds, second, begin, waiting } = at;
  expect(await holds.start(second, { choice: undefined, begin })).toMatchObject({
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
  using _tools = daemon(dir.path, () => ({ state: "running", episode: "seat_1" }));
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
  using tools = daemon(dir.path, () => ({ state: "exited", episode: "seat_1", end: SEEN }));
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
  using tools = daemon(dir.path, () => ({ state: "exited", episode: "seat_1", end: lost }));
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
  using tools = daemon(dir.path, () => ({ state: "exited", episode: "seat_2", end: SEEN }));
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  expect(await at.holds.start(at.second, { choice: undefined, begin: at.begin })).toMatchObject({
    waitingOn: [{ run, tools: [{ tool: "worker", state: "unknown" }] }],
  });
  expect(at.begun).toEqual([]);
  expect(at.first()?.isRetired).toBe(false);
});

test("a run that waits goes on by itself once the tool is gone", async () => {
  let asked = 0;
  using dir = replayDirectory();
  using tools = daemon(dir.path, () => {
    asked += 1;
    if (asked > 1) {
      return { state: "exited", episode: "seat_1", end: SEEN };
    }
    return { state: "running", episode: "seat_1" };
  });
  using store = new WorkflowStore(":memory:");
  const at = await world(store, dir.path);
  tools.free();
  expect(await at.holds.start(at.second, { choice: "wait", begin: at.begin })).toMatchObject({
    cut: "closed",
    took: [at.waiting()],
  });
  expect(asked).toBeGreaterThan(1);
  expect(at.begun).toEqual(["second"]);
});
