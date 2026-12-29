import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { type CheckObjective, on, program, spec } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { BatchTakes } from "../adapters/sqlite/batch-takes.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { firstSlotHeld, id, pages, reason, runnerIn } from "./_held-batch.ts";
import { run } from "./_inspection.ts";
import { closedWorker, heldDaemon, SEEN, settlementContext, workerIn } from "./_settled-worker.ts";
import { startProgramCoordinators } from "./program-coordinators.ts";
import { settleRun } from "./run-settlement.ts";

const THREE = 3;
const SHORT_MS = 1000;
const alive = (): { state: "running"; episode: string } => ({ state: "running", episode: "seat_1" });
const recovered = { isRetired: true, cleanupFault: { recoveredAt: expect.any(Number) } };

function slotState(db: WorkflowStore, slot: number): object {
  const found = new Batches(db).read(id)?.slots.at(slot);
  if (found === undefined) {
    throw new Error(`Missing slot ${slot}`);
  }
  return found;
}

/**
 * A program whose one tool takes the shared workspace `root` for itself. A batch slot takes a
 * workspace for itself only this way: a slot with one plain endpoint shares it.
 */
function aloneIn(root: string): ProgramPlan {
  const world = cap.endpoint("world", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: { id: "world", cwd: root, workspace: "shared", argv: ["/bin/true"], adapter: "a" },
      catalog: { adapter: "a", revision: "1" },
      actions: ["step"],
      cleanupMs: SHORT_MS,
    },
  });
  const objective: CheckObjective = {
    action: "world.step",
    timeoutMs: SHORT_MS,
    caps: [world],
    contract: spec({
      scope: "alone",
      limit: 2,
      proof: "world.done",
      effects: { "world.step": { input: {}, outcomes: { "world.done": {} } } },
    }),
  };
  const source = program({
    name: "alone",
    caps: [world],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request }) => request("world.step", {})),
      on({ id: "done", when: "world.done" }, ({ stop }) => stop("success")),
    ],
  });
  return verifiedPlan(compileProgram(source, objective));
}

test("a batch asked from inside waits, and goes on by itself once the tool is proven gone", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, () => ({ state: "exited", episode: "seat_1", end: SEEN }));
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  tools.free();
  const { groups, stop } = runnerIn(db, dir.path);
  const answer = await groups.submit({ action: "recover", id });
  expect(new Endpoints(db).read(first)).toMatchObject(recovered);
  expect(slotState(db, 1)).not.toHaveProperty("state", "queued");
  expect(answer).not.toHaveProperty("held");
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});

test("a take that cannot stop the tools starts nothing and says what still holds the place", async () => {
  using dir = replayDirectory();
  using _tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  const { groups, stop } = runnerIn(db, dir.path);
  expect(await groups.submit({ action: "take", id, onHeld: "take" })).toMatchObject({
    waitingOn: [{ batch: id, slot: "0", run: first, reason: expect.stringContaining(reason) }],
  });
  expect(slotState(db, 1)).toHaveProperty("state", "queued");
  expect(new Endpoints(db).read(first)?.isRetired).toBe(false);
  stop.abort();
});

test("a caller that waits and one that takes get the same answer once the take frees the place", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  const { groups, stop } = runnerIn(db, dir.path);
  const waiting = groups.submit({ action: "recover", id });
  tools.free();
  const taken = groups.submit({ action: "take", id, onHeld: "take" });
  const [waited, took] = await Promise.all([waiting, taken]);
  expect(waited).toEqual(took);
  expect(took).not.toHaveProperty("waitingOn");
  expect(new Endpoints(db).read(first)).toMatchObject(recovered);
  expect(slotState(db, 1)).not.toHaveProperty("state", "queued");
  stop.abort();
});

test("a take chosen once is applied again to each slot that ends uncertain later", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(THREE));
  tools.free();
  const { groups, stop } = runnerIn(db, dir.path);
  // No tool starts here, so each later slot ends uncertain and would hold the place for the next.
  const answer = await groups.submit({ action: "recover", id, onHeld: "take" });
  expect(new Endpoints(db).read(first)).toMatchObject(recovered);
  expect(slotState(db, 0)).toMatchObject({ state: "settled", disposition: "success" });
  expect(slotState(db, 1)).toMatchObject({ state: "settled", disposition: "uncertain" });
  expect(slotState(db, 2)).not.toHaveProperty("state", "queued");
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});

test("a take that could not stop the tools is applied again by the next program service, unasked", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(THREE));
  const before = runnerIn(db, dir.path);
  expect(await before.groups.submit({ action: "take", id, onHeld: "take" })).toMatchObject({
    waitingOn: [{ slot: "0", run: first }],
  });
  before.stop.abort();
  tools.free();
  // The store is all the next program service has of what was asked.
  const { groups, stop } = runnerIn(db, dir.path);
  // An answer waits for a take that is under way, so this one comes once the take is through.
  const answer = await groups.submit({ action: "recover", id, onHeld: "ask" });
  expect(new Endpoints(db).read(first)).toMatchObject(recovered);
  // No tool starts here, so the second slot ends uncertain too, and the kept take closes it as well.
  expect(slotState(db, 1)).toMatchObject({ state: "settled", disposition: "uncertain" });
  expect(slotState(db, 2)).not.toHaveProperty("state", "queued");
  expect(answer).not.toHaveProperty("waitingOn");
  // The batch has no slot left to start, so nothing is kept of the take.
  expect(new BatchTakes(db).all()).toEqual([]);
  stop.abort();
});

test("a batch whose caller only asked is left as it is by the next program service", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  const before = runnerIn(db, dir.path);
  const held = { waitingOn: [{ slot: "0", run: first }] };
  expect(await before.groups.submit({ action: "recover", id, onHeld: "ask" })).toMatchObject(held);
  before.stop.abort();
  tools.free();
  const { groups, stop } = runnerIn(db, dir.path);
  // A take under way would hold this answer back and leave nothing to wait on.
  expect(await groups.submit({ action: "recover", id, onHeld: "ask" })).toMatchObject(held);
  expect(new Endpoints(db).read(first)?.isRetired).toBe(false);
  expect(slotState(db, 1)).toHaveProperty("state", "queued");
  stop.abort();
});

test("take frees a held place while another slot of the batch is at work", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2, { capacity: 2 }));
  expect(slotState(db, 1)).toHaveProperty("state", "active");
  tools.free();
  const { groups, stop } = runnerIn(db, dir.path, { shouldDeferPump: true });
  const answer = await groups.submit({ action: "take", id, onHeld: "take" });
  expect(new Endpoints(db).read(first)).toMatchObject(recovered);
  expect(answer).not.toHaveProperty("held");
  stop.abort();
});

test("a slot that stands behind an outside run's failed cleanup shows it, and take on the batch frees it", async () => {
  using dir = replayDirectory();
  using tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const ctx = settlementContext(db, dir.path);
  await settleRun(ctx, closedWorker(ctx, dir.path), Date.now());
  new Batches(db).admit(id, aloneIn(dir.path), pages(1));
  const { groups, stop } = runnerIn(db, dir.path);
  const behind = {
    batch: id,
    slot: "0",
    run,
    workspace: canonicalWorkspace(dir.path).workspacePath,
    reason: expect.stringContaining(reason),
  };
  expect(await groups.submit({ action: "recover", id, onHeld: "ask" })).toMatchObject({
    waitingOn: [behind],
  });
  expect(slotState(db, 0)).toHaveProperty("state", "active");
  tools.free();
  const answer = await groups.submit({ action: "take", id, onHeld: "take" });
  expect(ctx.rows.read(run)).toMatchObject(recovered);
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});

test("inspect says what a batch and a run that has not started stand behind", async () => {
  using dir = replayDirectory();
  using _tools = heldDaemon(dir.path, alive);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  const ctx = settlementContext(db, dir.path);
  await settleRun(ctx, closedWorker(ctx, dir.path), Date.now());
  const second: Lifetime = {
    run: "second",
    key: "second",
    subject: "record",
    started: 1,
    plan: workerIn(dir.path),
  };
  ctx.rows.save(second);
  using resources = new DisposableStack();
  const { dispatch } = startProgramCoordinators(db, dir.path, {
    journal: new ReactionStore(db),
    resources,
    failed: () => undefined,
  });
  expect(await dispatch({ action: "inspect", id })).toMatchObject({
    held: [{ slot: "0", run: first, reason }],
    waitingOn: [{ slot: "0", run: first, reason }],
  });
  expect(await dispatch({ action: "inspect", id: "second" })).toMatchObject({
    waitingOn: [{ run, workspace: canonicalWorkspace(dir.path).workspacePath }],
  });
});
