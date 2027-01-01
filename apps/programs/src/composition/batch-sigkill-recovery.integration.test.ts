import { expect, test } from "bun:test";
import { verifyBatch } from "@seatd/program/reactions";
import { ATTEMPT_LEASES_CAPABILITY } from "@seatd/protocol/attempt-leases";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_UNKNOWN_LAUNCH } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { capLaunchKey, deterministicUuidV4 } from "../run/cluster-order.policy.ts";
import type { Live } from "../run/lifetime.types.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  buildChildAndParentPlans,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";
import { causalInspection } from "./causal-inspection.ts";
import { startProgramCoordinators } from "./program-coordinators.ts";
import { subtreeRetirement } from "./subtree-retirement.ts";

const TWO_SLOTS = 2;
const POLL_MS = 20;
const SETTLE_TIMEOUT_MS = 5000;
const LEASE_TTL_MS = 60_000;
const SEAT_PREFIX_LENGTH = 16;
const PRODUCER_EPOCH = deterministicUuidV4(["producer-epoch", "1"]);

interface SeededRestartState {
  readonly batchId: string;
  readonly slot0Run: string;
  readonly slot1Run: string;
  readonly slot1LaunchKey: string;
  readonly environments: JsonObject[];
  readonly launches: ReadonlyMap<string, JsonObject>;
}

function deadLaunchReply(
  run: string,
  meta: {
    readonly capId: string;
    readonly launchKey: string;
    readonly dirPath: string;
    readonly live: Live;
  },
): JsonObject {
  const { capId, launchKey, dirPath, live } = meta;
  const { binding } = live;
  const { realm } = binding;
  return {
    launchKey,
    scoped: true,
    declaration: capId,
    session: `${run}:${capId}`,
    seat: live.seat,
    cwd: dirPath,
    directory: dirPath,
    status: "failed",
    episode: "seat_1",
    source: live.source,
    child: live.child,
    generation: binding.generation,
    binding: {
      launch: binding.launch,
      realm: { run: realm.run, id: realm.id, revision: realm.revision },
      child: binding.child,
      generation: binding.generation,
    },
    assignment: { id: `work-${launchKey}`, attempt: live.attempt },
  };
}

function attachDeadLease(
  rows: Endpoints,
  row: Lifetime,
  meta: { readonly capId: string; readonly label: string; readonly dirPath: string },
): { readonly environment: JsonObject; readonly launchKey: string; readonly launch: JsonObject } {
  const { capId, label, dirPath } = meta;
  const launchKey = capLaunchKey(row.key, capId);
  if (row.live === undefined) {
    throw new Error(`Missing live handle for ${row.run}`);
  }
  const live = { ...row.live, seat: launchKey.slice(0, SEAT_PREFIX_LENGTH) };
  const environmentId = deterministicUuidV4(["env", row.run, label]);
  const leaseId = deterministicUuidV4(["lease", row.run, label]);
  rows.save({
    ...row,
    live,
    capLives: { [capId]: { ...live, kind: "pipe-tool" } },
    leaseBindings: { [capId]: { environmentId, leaseId, generation: "seat_1", fence: 1 } },
  });
  return {
    environment: {
      environmentId,
      leaseId,
      generation: "seat_1",
      fence: 1,
      state: "quarantined",
      episodeId: deterministicUuidV4(["episode", row.run, capId]),
      runId: deterministicUuidV4(["run", row.run]),
      expiresAtMs: Date.now() + LEASE_TTL_MS,
      endReason: "restart",
    },
    launchKey,
    launch: deadLaunchReply(row.run, { capId, launchKey, dirPath, live }),
  };
}

function seedDeadLeases(
  store: WorkflowStore,
  input: {
    readonly dirPath: string;
    readonly parentRun: string;
    readonly childPlan: ReturnType<typeof buildChildAndParentPlans>["childPlan"];
    readonly slots: readonly { readonly id: string; readonly run: string }[];
  },
): { readonly environments: JsonObject[]; readonly launches: Map<string, JsonObject> } {
  const { dirPath, parentRun, childPlan, slots } = input;
  const rows = new Endpoints(store);
  const now = Date.now();
  const environments: JsonObject[] = [];
  const launches = new Map<string, JsonObject>();
  const add = (row: Lifetime | undefined, capId: string, label: string): void => {
    if (row === undefined) {
      throw new Error(`Missing row for ${label}`);
    }
    const seeded = attachDeadLease(rows, row, { capId, label, dirPath });
    environments.push(seeded.environment);
    launches.set(seeded.launchKey, seeded.launch);
  };
  add(rows.read(parentRun), "author", "parent");
  for (const slot of slots) {
    admitAndDispatchInitial(store, childPlan, { run: slot.run, key: slot.run, capId: "drill", at: now });
    add(rows.read(slot.run), "drill", slot.id);
  }
  return { environments, launches };
}

function seedLiveParentWithActiveBatch(
  store: WorkflowStore,
  dirPath: string,
  parentRun: string,
): SeededRestartState {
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
    ],
    capacity: TWO_SLOTS,
    maxActions: TWO_SLOTS * STEPS_RUN,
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
  const [slot0, slot1] = group.slots;
  if (slot0 === undefined || slot1 === undefined) {
    throw new Error("Expected two active batch slots");
  }
  const seeded = seedDeadLeases(store, { dirPath, parentRun, childPlan, slots: [slot0, slot1] });
  return {
    batchId: link.child,
    slot0Run: slot0.run,
    slot1Run: slot1.run,
    slot1LaunchKey: capLaunchKey(slot1.run, "drill"),
    ...seeded,
  };
}

function restartStandIn(dirPath: string, state: SeededRestartState, blockedBundle?: string): Disposable {
  const capabilities = [...Object.values(MANAGED_CAPABILITY), ATTEMPT_LEASES_CAPABILITY];
  return standIn(dirPath, capabilities, {
    inspect: ({ launchKey }: JsonObject): JsonValue => {
      let entry: JsonObject | undefined;
      if (typeof launchKey === "string") {
        entry = state.launches.get(launchKey);
      }
      if (entry === undefined) {
        return { ok: false, error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_LAUNCH };
      }
      return { ok: true, result: entry };
    },
    release: ({ bundle = "" }: JsonObject): JsonValue => {
      if (blockedBundle !== undefined && bundle === blockedBundle) {
        return { ok: false, error: "BACKEND_DENIED", reason: "slot-1 tool still running" };
      }
      return { ok: true, result: { bundle, ids: ["any"], released: true } };
    },
    undefined: ({ action }: JsonObject): JsonValue => {
      if (action === "inspect") {
        return {
          ok: true,
          result: { producerEpoch: PRODUCER_EPOCH, environments: state.environments, hasMore: false },
        };
      }
      return {
        ok: true,
        result: { producerEpoch: PRODUCER_EPOCH, status: "revoked", idempotentReplay: false },
      };
    },
  });
}

function bootCoordinators(store: WorkflowStore, dirPath: string, resources: DisposableStack): void {
  startProgramCoordinators(store, dirPath, {
    journal: new ReactionStore(store),
    resources,
    failed(error: unknown): never {
      throw error;
    },
  });
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
}

test("restarting after SIGKILL of Seatd and all tools retires an open attached batch instead of stranding slots in withdrawing", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const state = seedLiveParentWithActiveBatch(store, dir.path, "sigkill-parent");
  using _daemon = restartStandIn(dir.path, state);
  const rows = new Endpoints(store);
  const batches = new Batches(store);
  const links = new Links(store);
  using resources = new DisposableStack();
  bootCoordinators(store, dir.path, resources);

  await waitUntil(() => rows.read("sigkill-parent")?.settled === true);
  await waitUntil(
    () =>
      batches
        .read(state.batchId)
        ?.slots.every((slot) => slot.state !== "withdrawing" && slot.state !== "active") === true,
  );

  expect(rows.read("sigkill-parent")).toMatchObject({ settled: true, isRetired: true });
  expect(rows.read("sigkill-parent")?.fault).toContain("Lease owner unavailable after restart");
  expect(links.parent(state.batchId)?.state).toBe("cancelled");
  expect(rows.read(state.slot0Run)).toMatchObject({ settled: true, isRetired: true });
  expect(rows.read(state.slot1Run)).toMatchObject({ settled: true, isRetired: true });
  const settledBatch = batches.read(state.batchId);
  expect(
    settledBatch?.slots
      .map((slot) => slot.state)
      .every((slotState) => slotState === "cancelled" || slotState === "settled"),
  ).toBe(true);
  expect(causalInspection(store, "sigkill-parent")).toMatchObject({ isSubtreeRetired: true });
  expect(subtreeRetirement(store, "sigkill-parent")).toEqual({ isSubtreeRetired: true, unretired: [] });
});

test("restarting after SIGKILL keeps isSubtreeRetired false when a batch slot tool refuses release", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const state = seedLiveParentWithActiveBatch(store, dir.path, "sigkill-held-parent");
  using _daemon = restartStandIn(dir.path, state, `capacity-${state.slot1LaunchKey}`);
  const rows = new Endpoints(store);
  using resources = new DisposableStack();
  bootCoordinators(store, dir.path, resources);

  await waitUntil(
    () => rows.read("sigkill-held-parent")?.settled === true && rows.read(state.slot1Run)?.settled === true,
  );
  expect(rows.read(state.slot1Run)?.isRetired).toBe(false);
  expect(causalInspection(store, "sigkill-held-parent")).toMatchObject({ isSubtreeRetired: false });
  expect(
    subtreeRetirement(store, "sigkill-held-parent").unretired.some((node) => node.id === state.slot1Run),
  ).toBe(true);
});
