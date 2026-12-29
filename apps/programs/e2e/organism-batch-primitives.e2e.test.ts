import { expect, test } from "bun:test";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { ancestorCeilingOf } from "../src/adapters/sqlite/subprogram-schema.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { buildSubjectAndRaceParent, waitClosed, waitFor, writeRacePeer } from "./_organism-fixtures.ts";
import {
  buildKeyedKeyToKeyReplaceParent,
  buildKeyedReplaceParent,
  buildNestedBatchParent,
} from "./_organism-nested-fixtures.ts";
import { isolated, LIMIT_MS } from "./_program-session.ts";

const FAST_RACE_CEILING_MS = 10_000;
const EAGER_CANCEL_CEILING_MS = 5000;

function waitChildCancelled(root: string, childId: string): Promise<boolean> {
  return waitFor(() => {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const link = new Links(store).parent(childId);
    const row = new Endpoints(store).read(childId);
    if (link?.state === "cancelled" && row?.settled === true && row.isRetiring !== true) {
      return true;
    }
  }, "displaced child eagerly cancelled");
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
    const settled = await waitClosed(daemon, "subject-race-run");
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

    const grandChildId = await waitFor(() => {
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
    }, "grandchild link created");

    await programs.cancel({ id: "outer-nested-batch" });
    const [outerOutcome] = await Promise.allSettled([outerRun]);
    expect(outerOutcome?.status).toBeDefined();

    await waitFor(() => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const row = new Endpoints(store).read(grandChildId);
      if (row?.settled === true && row.isRetiring !== true) {
        return row;
      }
    }, "grandchild cancelled and retired");
  },
  LIMIT_MS,
);

test(
  "scope.keyed replace-by-key eagerly cancels displaced continuation attachments",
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

    const displacedChildId = await waitFor(() => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [link] = new Links(store).list("keyed-replace-run");
      if (link?.state === "running") {
        return link.child;
      }
    }, "displaced child running");

    const replaceStartedAt = Date.now();
    await programs.keyed({
      id: "keyed-replace-run",
      scope: "frontier",
      key: "epoch-2",
      event: "frontierUpdated",
      eventId: "ev-replace-1",
      payload: { frontierId: "epoch-2" },
    });
    await keyedRun;

    const settledKeyed = await waitClosed(daemon, "keyed-replace-run");
    expect(settledKeyed.cut.disposition).toBe("success");
    await waitChildCancelled(root, displacedChildId);
    expect(Date.now() - replaceStartedAt).toBeLessThan(EAGER_CANCEL_CEILING_MS);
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
    await waitFor(() => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      if (new Endpoints(store).read("keyed-k2k-run")?.live !== undefined) {
        return true;
      }
    }, "keyed parent live");

    const epoch1 = programs.keyed({
      id: "keyed-k2k-run",
      scope: "frontier",
      key: "epoch-1",
      event: "frontierUpdated",
      eventId: "ev-k2k-1",
      payload: { frontierId: "epoch-1" },
    });
    const displacedChildId = await waitFor(() => {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [link] = new Links(store).list("keyed-k2k-run");
      if (link?.state === "running") {
        return link.child;
      }
    }, "epoch-1 child running");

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

    expect((await waitClosed(daemon, "keyed-k2k-run")).cut.disposition).toBe("success");
    await waitChildCancelled(root, displacedChildId);
    expect(Date.now() - replaceStartedAt).toBeLessThan(EAGER_CANCEL_CEILING_MS);
  },
  LIMIT_MS,
);
