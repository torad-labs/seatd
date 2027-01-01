import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { verifyBatch } from "@seatd/program/reactions";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { capLaunchKey } from "../run/cluster-order.policy.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  buildChildAndParentPlans,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";
import { programHost } from "./program-host.ts";
import { subtreeRetirement } from "./subtree-retirement.ts";

const BATCH_CAPACITY = 2;
const THREE_SLOTS = 3;

interface SeededKilledHard {
  readonly batchId: string;
  readonly slot0Run: string;
  readonly slot1Run: string;
  readonly slot2Run: string;
  readonly slot1Bundle: string;
}

function closeEndpointRow(
  store: WorkflowStore,
  run: string,
  options: { readonly isRetired: boolean; readonly tool: string; readonly reason?: string },
): void {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const now = Date.now();
  journal.capture(run, { input: { kind: "invalidate", reason: "cancelled", version: 1 }, at: now });
  const row = rows.read(run);
  if (row === undefined) {
    throw new Error(`Missing endpoint row for ${run}`);
  }
  const seat = row.live?.seat ?? `${options.tool}-seat`;
  rows.save({
    ...row,
    settled: true,
    isRetired: options.isRetired,
    ...(!options.isRetired && {
      cleanupFault: {
        reason: options.reason ?? `Lease for ${options.tool} remains quarantined`,
        at: now,
        held: [{ tool: options.tool, seat }],
      },
    }),
  });
}

function admitThreeSlotBatch(
  store: WorkflowStore,
  dirPath: string,
  parentRun: string,
): {
  readonly batchId: string;
  readonly childPlan: ReturnType<typeof buildChildAndParentPlans>["childPlan"];
  readonly slots: readonly [
    { readonly id: string; readonly run: string },
    { readonly id: string; readonly run: string },
    { readonly id: string; readonly run: string },
  ];
} {
  const { childPlan, parentPlan } = buildChildAndParentPlans(dirPath);
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const batches = new Batches(store);
  const manifest = verifyBatch(childPlan, {
    version: 1,
    slots: [
      { id: "slot-0", subject: "s0" },
      { id: "slot-1", subject: "s1" },
      { id: "slot-2", subject: "s2" },
    ],
    capacity: BATCH_CAPACITY,
    maxActions: THREE_SLOTS * STEPS_RUN,
    completion: { minimumSuccesses: 1 },
  });
  advanceParentToSentAttachment(store, parentPlan, {
    run: parentRun,
    proposal: JSON.stringify(childPlan),
    batch: JSON.stringify(manifest),
  });
  const req = journal.read(parentRun).cut.request;
  if (req === undefined) {
    throw new Error("Missing parent attachment request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  const group = batches.admit(link.child, childPlan, manifest);
  batches.claim();
  const [slot0, slot1, slot2] = group.slots;
  if (slot0 === undefined || slot1 === undefined || slot2 === undefined) {
    throw new Error("Expected three batch slots");
  }
  return { batchId: link.child, childPlan, slots: [slot0, slot1, slot2] };
}

function seedKilledHardSubtree(
  store: WorkflowStore,
  dirPath: string,
  options: {
    readonly parentRun: string;
    readonly isParentRetired: boolean;
    readonly isSlot1Retired: boolean;
  },
): SeededKilledHard {
  const { batchId, childPlan, slots } = admitThreeSlotBatch(store, dirPath, options.parentRun);
  const [slot0, slot1, slot2] = slots;
  const batches = new Batches(store);
  const now = Date.now();
  admitAndDispatchInitial(store, childPlan, { run: slot0.run, key: slot0.run, capId: "drill", at: now });
  admitAndDispatchInitial(store, childPlan, { run: slot1.run, key: slot1.run, capId: "drill", at: now });
  batches.finish(slot0.run, { disposition: "uncertain", isQuarantined: true });
  batches.finish(slot1.run, { disposition: "uncertain", isQuarantined: true });
  store.db.run("UPDATE extension_links SET state = 'returned' WHERE child = ?", [batchId]);
  closeEndpointRow(store, slot0.run, { isRetired: true, tool: "drill" });
  closeEndpointRow(store, slot1.run, { isRetired: options.isSlot1Retired, tool: "drill" });
  closeEndpointRow(store, options.parentRun, { isRetired: options.isParentRetired, tool: "author" });
  return {
    batchId,
    slot0Run: slot0.run,
    slot1Run: slot1.run,
    slot2Run: slot2.run,
    slot1Bundle: `capacity-${capLaunchKey(slot1.run, "drill")}`,
  };
}

type ProgramResponder = NonNullable<Parameters<typeof standIn>[2]["program"]>;

function openHost(store: WorkflowStore, dirPath: string, blockedBundles: ReadonlySet<string>): Disposable {
  return programHost(store, dirPath, {
    failed(error: unknown): never {
      throw error;
    },
    bind: (respond: ProgramResponder): ReturnType<typeof standIn> =>
      standIn(dirPath, Object.values(MANAGED_CAPABILITY), {
        program: respond,
        release: ({ bundle = "" }: JsonObject): JsonValue => {
          if (typeof bundle === "string" && blockedBundles.has(bundle)) {
            return { ok: false, error: "BACKEND_DENIED", reason: "slot-1 tool still running" };
          }
          return { ok: true, result: { bundle, ids: ["any"], released: true } };
        },
      }),
  });
}

test("seatd take on a settled parent recovers its quarantined lease and settles retired quarantined and queued attached batch slots", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const seeded = seedKilledHardSubtree(store, dir.path, {
    parentRun: "browser-1",
    isParentRetired: false,
    isSlot1Retired: true,
  });
  using _host = openHost(store, dir.path, new Set());
  const wf = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });

  expect(await wf.call("inspect", { id: "browser-1" })).toMatchObject({
    isSubtreeRetired: false,
    unretired: expect.arrayContaining([
      { id: "browser-1", kind: "run", reason: "not-retired" },
      { id: seeded.slot0Run, kind: "batch-slot", reason: "slot:quarantined" },
      { id: seeded.slot1Run, kind: "batch-slot", reason: "slot:quarantined" },
      { id: seeded.slot2Run, kind: "batch-slot", reason: "slot:queued" },
    ]),
  });

  const taken = await wf.call("take", { id: "browser-1", onHeld: "take" });
  expect(taken).toMatchObject({ isSubtreeRetired: true });
  expect(taken).not.toHaveProperty("waitingOn");
  expect(new Endpoints(store).read("browser-1")).toMatchObject({
    settled: true,
    isRetired: true,
    cleanupFault: { recoveredAt: expect.any(Number) },
  });
  const batchAfter = new Batches(store).read(seeded.batchId);
  const slotStates = batchAfter?.slots.map(({ id, state, disposition }) => ({ id, state, disposition }));
  expect(slotStates).toEqual([
    { id: "slot-0", state: "settled", disposition: "uncertain" },
    { id: "slot-1", state: "settled", disposition: "uncertain" },
    { id: "slot-2", state: "cancelled", disposition: undefined },
  ]);
  expect(await wf.call("inspect", { id: "browser-1" })).toMatchObject({ isSubtreeRetired: true });
  expect(subtreeRetirement(store, "browser-1")).toEqual({ isSubtreeRetired: true, unretired: [] });

  // Repeated take after recovery is an idempotent no-op.
  expect(await wf.call("take", { id: "browser-1", onHeld: "take" })).toMatchObject({
    isSubtreeRetired: true,
  });
});

test("seatd take on an already-retired parent still settles retired quarantined attached batch slots", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  seedKilledHardSubtree(store, dir.path, {
    parentRun: "browser-2",
    isParentRetired: true,
    isSlot1Retired: true,
  });
  using _host = openHost(store, dir.path, new Set());
  const wf = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });

  expect(await wf.call("inspect", { id: "browser-2" })).toMatchObject({ isSubtreeRetired: false });
  expect(await wf.call("take", { id: "browser-2", onHeld: "take" })).toMatchObject({
    isSubtreeRetired: true,
  });
  expect(await wf.call("inspect", { id: "browser-2" })).toMatchObject({ isSubtreeRetired: true });
});

test("seatd take refuses to clear a quarantined attached batch slot while its own tool cannot be stopped", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const seeded = seedKilledHardSubtree(store, dir.path, {
    parentRun: "browser-3",
    isParentRetired: false,
    isSlot1Retired: false,
  });
  const blocked = new Set([seeded.slot1Bundle]);
  using _host = openHost(store, dir.path, blocked);
  const wf = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });

  const partial = await wf.call("take", { id: "browser-3", onHeld: "take" });
  expect(partial).toMatchObject({
    isSubtreeRetired: false,
    waitingOn: [{ run: seeded.slot1Run, reason: expect.stringContaining("slot-1 tool still running") }],
  });
  expect(new Endpoints(store).read("browser-3")?.isRetired).toBe(true);
  expect(new Endpoints(store).read(seeded.slot1Run)?.isRetired).toBe(false);
  const batchMid = new Batches(store).read(seeded.batchId);
  expect(batchMid?.slots.find((slot) => slot.id === "slot-0")?.state).toBe("settled");
  expect(batchMid?.slots.find((slot) => slot.id === "slot-1")?.state).toBe("quarantined");
  expect(batchMid?.slots.find((slot) => slot.id === "slot-2")?.state).toBe("cancelled");
  expect(await wf.call("inspect", { id: "browser-3" })).toMatchObject({ isSubtreeRetired: false });

  blocked.clear();
  const final = await wf.call("take", { id: "browser-3", onHeld: "take" });
  expect(final).toMatchObject({ isSubtreeRetired: true });
  expect(final).not.toHaveProperty("waitingOn");
  expect(new Endpoints(store).read(seeded.slot1Run)?.isRetired).toBe(true);
  expect(new Batches(store).read(seeded.batchId)?.slots.find((slot) => slot.id === "slot-1")).toMatchObject({
    state: "settled",
    disposition: "uncertain",
  });
  expect(await wf.call("inspect", { id: "browser-3" })).toMatchObject({ isSubtreeRetired: true });
});
