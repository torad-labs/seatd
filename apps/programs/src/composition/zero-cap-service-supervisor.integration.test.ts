import { expect, test } from "bun:test";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { replayProgram } from "../run/_replay-program.ts";
import {
  buildLeafChildPlan,
  buildZeroCapSupervisorPlan,
  CHILD_LIMIT,
  EPOCH_LIMIT,
  FIVE_WAVES,
  openZeroCapRun,
  registerEpochOneLoop,
  runSupervisorWave,
  THIRD_EPOCH,
} from "./_zero-cap-supervisor-fixture.ts";

test("zero-cap orchestrator admits, opens with empty capLives, runs a child, and replays cleanly", async () => {
  const childPlan = buildLeafChildPlan();
  const plan = buildZeroCapSupervisorPlan(childPlan, {
    mode: "autonomous",
    targetWaves: 1,
    perEpochCount: 1,
  });
  using store = new WorkflowStore(":memory:");
  const ctx = await openZeroCapRun(store, plan, "zero-cap-once");
  expect(ctx.isManaged).toBe(true);
  expect(ctx.isMulti).toBe(true);
  expect(ctx.capLives).toEqual({});

  runSupervisorWave({ store, ...ctx }, "zero-cap-once", {
    at: ctx.at,
    actionsToConsume: 1,
    isCleanSettlement: true,
  });
  ctx.journal.commit("zero-cap-once", ctx.journal.read("zero-cap-once").revision, {
    at: ctx.at,
    input: { kind: "reduce" },
  });
  expect(ctx.journal.read("zero-cap-once").cut.cleanup).toBe("pending");
  ctx.journal.commit("zero-cap-once", ctx.journal.read("zero-cap-once").revision, {
    at: ctx.at,
    input: { kind: "settleCleanup", result: "proven" },
  });
  expect(await replayProgram(ctx.journal.history("zero-cap-once"))).toMatchObject({
    phase: "closed",
    disposition: "success",
    cleanup: "proven",
  });
});

test("mode service zero-cap supervisor rolls settled child escrow while autonomous stays bounded", async () => {
  const childPlan = buildLeafChildPlan();
  const servicePlan = buildZeroCapSupervisorPlan(childPlan, {
    mode: "service",
    targetWaves: FIVE_WAVES,
    perEpochCount: EPOCH_LIMIT,
  });
  using serviceStore = new WorkflowStore(":memory:");
  const serviceCtx = await openZeroCapRun(serviceStore, servicePlan, "svc-supervisor");
  for (let wave = 1; wave <= FIVE_WAVES; wave += 1) {
    runSupervisorWave({ store: serviceStore, ...serviceCtx }, "svc-supervisor", {
      at: serviceCtx.at,
      actionsToConsume: CHILD_LIMIT,
      isCleanSettlement: wave % 2 === 1,
    });
  }
  expect(serviceCtx.journal.read("svc-supervisor").cut.serviceEpoch).toBe(THIRD_EPOCH);
  expect(serviceCtx.links.list("svc-supervisor").map((entry) => entry.serviceEpoch)).toEqual([
    1,
    1,
    EPOCH_LIMIT,
    EPOCH_LIMIT,
    THIRD_EPOCH,
  ]);

  const autonomousPlan = buildZeroCapSupervisorPlan(childPlan, {
    mode: "autonomous",
    targetWaves: FIVE_WAVES,
    perEpochCount: EPOCH_LIMIT,
  });
  using autoStore = new WorkflowStore(":memory:");
  const autoCtx = await openZeroCapRun(autoStore, autonomousPlan, "auto-supervisor");
  for (let wave = 1; wave <= EPOCH_LIMIT; wave += 1) {
    runSupervisorWave({ store: autoStore, ...autoCtx }, "auto-supervisor", {
      at: autoCtx.at,
      actionsToConsume: CHILD_LIMIT,
      isCleanSettlement: false,
    });
  }
  autoCtx.journal.commit("auto-supervisor", autoCtx.journal.read("auto-supervisor").revision, {
    at: autoCtx.at,
    input: { kind: "reduce" },
  });
  expect(autoCtx.journal.read("auto-supervisor").cut.disposition).toBe("exhausted");
});

test("service epoch rollover frees settled subprogram loops while keeping open ones charged", async () => {
  const childPlan = buildLeafChildPlan();
  const threeSlotPlan = buildZeroCapSupervisorPlan(childPlan, {
    mode: "service",
    targetWaves: FIVE_WAVES,
    perEpochCount: EPOCH_LIMIT,
    extensionCount: THIRD_EPOCH,
  });
  using store = new WorkflowStore(":memory:");
  const ctx = await openZeroCapRun(store, threeSlotPlan, "svc-sub-epoch");
  const loops = new SpawnedLoopStore(store);
  const limits = threeSlotPlan.objective.extension;
  if (limits === undefined) {
    throw new Error("Expected extension limits");
  }
  registerEpochOneLoop(loops, { parent: "svc-sub-epoch", child: "loop-open-1", plan: childPlan, at: ctx.at });
  for (let wave = 1; wave <= EPOCH_LIMIT; wave += 1) {
    runSupervisorWave({ store, ...ctx }, "svc-sub-epoch", {
      at: ctx.at,
      actionsToConsume: CHILD_LIMIT,
      isCleanSettlement: false,
    });
  }
  expect(ctx.journal.read("svc-sub-epoch").cut.serviceEpoch).toBe(EPOCH_LIMIT);
  expect(ctx.links.availableEscrow("svc-sub-epoch", limits)).toEqual({
    actions: CHILD_LIMIT * EPOCH_LIMIT,
    children: EPOCH_LIMIT,
    proposals: EPOCH_LIMIT,
  });
  loops.markState("loop-open-1", "settled");
  expect(ctx.links.availableEscrow("svc-sub-epoch", limits)).toEqual({
    actions: CHILD_LIMIT * THIRD_EPOCH,
    children: THIRD_EPOCH,
    proposals: THIRD_EPOCH,
  });
  expect(loops.read("loop-open-1")?.state).toBe("settled");
});
