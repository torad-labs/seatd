import { expect, test } from "bun:test";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { ancestorCeilingOf } from "../src/adapters/sqlite/subprogram-schema.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { buildSubjectAndRaceParent, TIMEOUT_MS, writeRacePeer } from "./_organism-fixtures.ts";
import {
  buildKeyedKeyToKeyReplaceParent,
  buildKeyedReplaceParent,
  buildNestedBatchParent,
} from "./_organism-nested-fixtures.ts";
import { buildSingleAttachCrashAndReturnOrganism } from "./_organism-single-attach.ts";
import { isolated, LIMIT_MS, snapshot, waitSettledEndpoint, waitUntil } from "./_program-session.ts";

const FAST_RACE_CEILING_MS = 10_000;
const EAGER_CANCEL_CEILING_MS = 5000;
const SINGLE_CRASH_RECOVERY_CEILING_MS = 15_000;
const EXPECTED_ERA_TWO_LOSS = 0.125;

function runningChild(root: string, id: string): Promise<string> {
  return waitUntil(
    `${id} child running`,
    () => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [link] = new Links(store).list(id);
      if (link?.state === "running") {
        return link.child;
      }
    },
    { timeoutMs: TIMEOUT_MS },
  );
}

function waitChildCancelled(root: string, childId: string): Promise<boolean> {
  return waitUntil(
    "displaced child eagerly cancelled",
    () => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const link = new Links(store).parent(childId);
      const row = new Endpoints(store).read(childId);
      if (link?.state === "cancelled" && row?.settled === true && row.isRetiring !== true) {
        return true;
      }
    },
    { timeoutMs: TIMEOUT_MS },
  );
}

test(
  "single-child attach forwards custom subject, shouldPreemptOnStop cancels active losers and reports winningSlots",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const peerPath = await writeRacePeer(home);
    const parentPlan = buildSubjectAndRaceParent(home, peerPath);

    const startedAt = Date.now();
    await programs.run({
      id: "subject-race-run",
      plan: JSON.parse(JSON.stringify(parentPlan)),
      subject: "root-subject",
    });
    const settled = await waitSettledEndpoint(daemon, "subject-race-run", TIMEOUT_MS);
    const elapsedMs = Date.now() - startedAt;

    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values?.childSeen).toBe("custom-frontier-42");
    expect(settled.cut.values?.batchStatus).toBe("stopped");
    expect(settled.cut.values?.skipped).toBe(2);
    expect(elapsedMs).toBeLessThan(FAST_RACE_CEILING_MS);
    const batchReceipt = settled.history.entries.find(
      (entry) => entry.input.kind === "receipt" && entry.input.receipt.outcome === "batchDone",
    );
    expect(batchReceipt?.input.kind === "receipt" && batchReceipt.input.receipt.fields?.winningSlots).toEqual(
      ["fast-slot"],
    );
  },
  LIMIT_MS,
);

test(
  "Batch->Child grandchildren inherit ancestor deadlines and cancel cleanly on parent cancel",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const { programs } = daemon.host;
    const peerPath = await writeRacePeer(home);

    const outerPlan = buildNestedBatchParent(home, peerPath);
    const outerRun = programs.run({
      id: "outer-nested-batch",
      plan: JSON.parse(JSON.stringify(outerPlan)),
      subject: "root",
    });

    const grandChildId = await waitUntil(
      "grandchild link created",
      () => {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        const links = new Links(store);
        const batches = new Batches(store);
        const [outerLink] = links.list("outer-nested-batch");
        if (!outerLink) {
          return;
        }
        const [slot] = batches.read(outerLink.child)?.slots ?? [];
        if (!slot) {
          return;
        }
        const [grandLink] = links.list(slot.run);
        if (!grandLink) {
          return;
        }
        expect(ancestorCeilingOf(store.db, new ReactionStore(store), { run: slot.run })).toBe(
          outerLink.deadline,
        );
        return grandLink.child;
      },
      { timeoutMs: TIMEOUT_MS },
    );

    await programs.cancel({ id: "outer-nested-batch" });
    await Promise.allSettled([outerRun]);
    expect((await snapshot(daemon, "outer-nested-batch")).cut.disposition).toBe("invalidated");

    await waitUntil(
      "grandchild cancelled and retired",
      () => {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        const row = new Endpoints(store).read(grandChildId);
        if (row?.settled === true && row.isRetiring !== true) {
          return row;
        }
      },
      { timeoutMs: TIMEOUT_MS },
    );
  },
  LIMIT_MS,
);

test(
  "initial keyed wake arriving while an unkeyed attach() is sent queues without cancelling the child and runs on waiting",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const { programs } = daemon.host;
    const peerPath = await writeRacePeer(home);

    const keyedPlan = buildKeyedReplaceParent(home, peerPath);
    const keyedRun = programs.run({
      id: "keyed-replace-run",
      plan: JSON.parse(JSON.stringify(keyedPlan)),
      subject: "fast:replacement",
    });

    const activeChildId = await runningChild(root, "keyed-replace-run");

    await programs.keyed({
      id: "keyed-replace-run",
      scope: "frontier",
      key: "epoch-2",
      event: "frontierUpdated",
      eventId: "ev-replace-1",
      payload: { frontierId: "epoch-2" },
    });

    const midSnap = await snapshot(daemon, "keyed-replace-run");
    expect(midSnap.cut.phase).toBe("sent");
    expect(midSnap.cut.queuedKeyed?.map((entry) => entry.key)).toEqual(["epoch-2"]);
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      expect(new Links(store).parent(activeChildId)?.state).toBe("running");
    }

    await Bun.write(`${home}/release-initial-child`, "go");
    await keyedRun;

    const settledKeyed = await waitSettledEndpoint(daemon, "keyed-replace-run", TIMEOUT_MS);
    expect(settledKeyed.cut.disposition).toBe("success");
    expect(settledKeyed.cut.values).toMatchObject({
      childSeen: `gate:${home}/release-initial-child`,
      keyedSeen: "epoch-2",
    });
    expect(await daemon.host.replayProgram({ id: "keyed-replace-run" })).toEqual(
      JSON.parse(JSON.stringify(settledKeyed.cut)),
    );
  },
  LIMIT_MS,
);

test(
  "scope.keyed key-to-key replacement (epoch-1 -> epoch-2) eagerly cancels the old epoch attachment",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const { programs } = daemon.host;
    const peerPath = await writeRacePeer(home);

    const keyedRun = programs.run({
      id: "keyed-k2k-run",
      plan: JSON.parse(JSON.stringify(buildKeyedKeyToKeyReplaceParent(home, peerPath))),
      subject: "root",
    });
    await waitUntil(
      "keyed parent live",
      () => {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        if (new Endpoints(store).read("keyed-k2k-run")?.live !== undefined) {
          return true;
        }
      },
      { timeoutMs: TIMEOUT_MS },
    );

    const epoch1 = programs.keyed({
      id: "keyed-k2k-run",
      scope: "frontier",
      key: "epoch-1",
      event: "frontierUpdated",
      eventId: "ev-k2k-1",
      payload: { frontierId: "epoch-1" },
    });
    const displacedChildId = await runningChild(root, "keyed-k2k-run");

    const replaceStartedAt = Date.now();
    await programs.keyed({
      id: "keyed-k2k-run",
      scope: "frontier",
      key: "epoch-2",
      event: "frontierUpdated",
      eventId: "ev-k2k-2",
      payload: { frontierId: "epoch-2" },
    });
    await epoch1;
    await keyedRun;

    expect((await waitSettledEndpoint(daemon, "keyed-k2k-run", TIMEOUT_MS)).cut.disposition).toBe("success");
    await waitChildCancelled(root, displacedChildId);
    expect(Date.now() - replaceStartedAt).toBeLessThan(EAGER_CANCEL_CEILING_MS);
  },
  LIMIT_MS,
);

test(
  "organism single-child attach propagates mid-request tool crash immediately and forwards typed stop payload to examiner.certify",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const orgPlan = await buildSingleAttachCrashAndReturnOrganism(home);

    const startedAt = Date.now();
    await programs.run({
      id: "single-org-crash-return",
      plan: JSON.parse(JSON.stringify(orgPlan)),
      subject: "campaign-1",
    });
    const settled = await waitSettledEndpoint(daemon, "single-org-crash-return", TIMEOUT_MS);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(SINGLE_CRASH_RECOVERY_CEILING_MS);
    expect(settled.cut.disposition).toBe("graduated");
    expect(settled.cut.values).toMatchObject({
      refusalCount: 1,
      promotedCount: 1,
      checkpointPath: "/ckpt/era-2.pt",
      valLoss: EXPECTED_ERA_TWO_LOSS,
      graduatedPlaybook: ["era-2-single"],
    });
  },
  LIMIT_MS,
);
