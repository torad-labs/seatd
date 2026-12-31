import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { capLaunchKey } from "../run/cluster-order.policy.ts";
import { replay } from "../run/reactions.policy.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  buildChildAndParentPlans,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";
import {
  BATCH_ONE_LOSS,
  runBatchReturnScenario,
  runSingleReturnScenario,
  SINGLE_LOSS,
} from "./_batch-attachment-scenarios.ts";
import { returnChild } from "./attachment-continuation.ts";
import { Attachments } from "./attachments.ts";
import { driveSingleAttachment } from "./batch-attachment.ts";
import { BatchRunner } from "./batch-runner.ts";
import { runCoordinator } from "./run-coordinator.ts";

const CRASH_PROPAGATION_CEILING_MS = 3000;
const EXPECTED_TWO_SLOTS = 2;

function createAttachmentWorld(
  store: WorkflowStore,
  root: string,
  signal: AbortSignal,
): ReturnType<typeof runCoordinator> {
  const managed = runCoordinator(store, root, {
    signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
  const groups = new BatchRunner(store, managed, signal);
  const attachments = new Attachments(store, managed, { root, signal, groups });
  groups.bindCancel((run: string) => attachments.cancelRun(run));
  return managed;
}

function inspectFailedDrillEndpoint(expectedLaunchKey: () => string): (payload: JsonObject) => JsonObject {
  return ({ launchKey = "" }: JsonObject): JsonObject => {
    if (launchKey === expectedLaunchKey()) {
      return {
        ok: true,
        result: {
          scoped: true,
          launchKey,
          seat: "child-seat",
          session: "child:drill",
          declaration: "drill",
          status: "failed",
          reason: "child process exited with code 1",
          episode: "seat_1",
        },
      };
    }
    return { ok: false, error: "BACKEND_DENIED", reason: "unknown managed launch" };
  };
}

function seedCrashParentAndSentChild(
  store: WorkflowStore,
  options: {
    readonly childPlan: ReturnType<typeof buildChildAndParentPlans>["childPlan"];
    readonly parentPlan: ReturnType<typeof buildChildAndParentPlans>["parentPlan"];
    readonly startedAt: number;
  },
): { readonly link: Link; readonly childCapLaunchKey: string } {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  advanceParentToSentAttachment(store, options.parentPlan, {
    run: "crash-parent",
    proposal: JSON.stringify(options.childPlan),
    batch: "",
  });
  const parentRequest = journal.read("crash-parent").cut.request;
  if (parentRequest === undefined) {
    throw new Error("Expected evolveBranch request");
  }
  const link = links.continueRun(parentRequest, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  admitAndDispatchInitial(store, options.childPlan, {
    run: link.child,
    key: "child-key",
    capId: "drill",
    at: options.startedAt,
  });
  return { link, childCapLaunchKey: capLaunchKey("child-key", "drill") };
}

test("driveSingleAttachment fails immediately when an in-flight sent child endpoint crashes instead of waiting for deadline", async () => {
  using dir = replayDirectory();
  const { childPlan, parentPlan } = buildChildAndParentPlans(dir.path);
  let expectedKey = "";
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    inspect: inspectFailedDrillEndpoint(() => expectedKey),
  });
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const abortController = new AbortController();
  const managed = createAttachmentWorld(store, dir.path, abortController.signal);
  const startedAt = Date.now();
  const { link, childCapLaunchKey } = seedCrashParentAndSentChild(store, {
    childPlan,
    parentPlan,
    startedAt,
  });
  expectedKey = childCapLaunchKey;
  expect(journal.read(link.child).cut.phase).toBe("sent");

  await driveSingleAttachment(
    {
      root: dir.path,
      links,
      rows,
      journal,
      managed,
      signal: abortController.signal,
      schedule: () => undefined,
      fail: (failedLink: Link): Promise<void> => {
        returnChild({ root: dir.path, store, links, rows, journal }, failedLink, { status: "incomplete" });
        return Promise.resolve();
      },
      deliver: () => Promise.resolve(),
    },
    link,
  );

  expect(Date.now() - startedAt).toBeLessThan(CRASH_PROPAGATION_CEILING_MS);
  expect(links.parent(link.child)?.result).toEqual({ status: "incomplete" });
  expect(
    returnChild({ root: dir.path, store, links, rows, journal }, link, {
      status: "success",
      reference: "late-proof",
      value: { valLoss: SINGLE_LOSS },
    }),
  ).toBe(false);
  const parentAfterReturn = journal.read("crash-parent");
  expect(parentAfterReturn.cut.receipt?.outcome).toBe("branchRefused");
  journal.commit("crash-parent", parentAfterReturn.revision, { at: Date.now(), input: { kind: "reduce" } });
  expect(replay(journal.history("crash-parent")).disposition).toBe("failure");
  abortController.abort();
});

test("Attachments.fail propagates mid-flight single-child faults immediately without waiting for link.deadline", async () => {
  using dir = replayDirectory();
  const { childPlan, parentPlan } = buildChildAndParentPlans(dir.path);
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    launch: () => ({ ok: false, error: "BACKEND_DENIED", reason: "worker crashed on launch" }),
  });
  using store = new WorkflowStore(":memory:");
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const abortController = new AbortController();
  const managed = createAttachmentWorld(store, dir.path, abortController.signal);

  const startedAt = Date.now();
  advanceParentToSentAttachment(store, parentPlan, {
    run: "fault-parent",
    proposal: JSON.stringify(childPlan),
    batch: "",
  });
  await managed.submit({ action: "recover", id: "fault-parent" });

  expect(Date.now() - startedAt).toBeLessThan(CRASH_PROPAGATION_CEILING_MS);
  const [settledLink] = links.list("fault-parent");
  expect(settledLink?.state).toBe("failed");
  expect(settledLink?.result).toEqual({ status: "incomplete" });
  expect(journal.read("fault-parent").cut.disposition).toBe("failure");
  expect(journal.read("fault-parent").cut.values?.refusalReason).toBe("incomplete");
  abortController.abort();
});

test("typed stop('success', payload) and terminal state survive across single, 1-slot, and multi-slot attachments", () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  const { childPlan, parentPlan } = buildChildAndParentPlans(dir.path);

  const single = runSingleReturnScenario(childPlan, parentPlan);
  expect(single.isDelivered).toBe(true);
  expect(single.disposition).toBe("success");
  expect(single.values).toMatchObject({
    checkpointPath: "/ckpt/single.pt",
    stepsRun: STEPS_RUN,
    valLoss: SINGLE_LOSS,
    branchResult: "promoted",
    branchStatus: "converged",
    batchStatus: "single",
    expected: 1,
    success: 1,
    valuesJson: JSON.stringify({ checkpointPath: "/ckpt/single.pt", stepsRun: STEPS_RUN }),
  });

  for (const slotCount of [1, EXPECTED_TWO_SLOTS]) {
    const batch = runBatchReturnScenario(slotCount, { childPlan, parentPlan });
    expect(batch.isDelivered).toBe(true);
    expect(batch.winningSlots).toEqual(["slot-0"]);
    expect(batch.disposition).toBe("success");
    expect(batch.parsedResultsCount).toBe(slotCount);
    expect(batch.values).toMatchObject({
      checkpointPath: "/ckpt/batch-win.pt",
      stepsRun: STEPS_RUN,
      valLoss: BATCH_ONE_LOSS,
      branchResult: "promoted",
      branchStatus: "converged",
      batchStatus: "complete",
      expected: slotCount,
      success: 1,
    });
  }
});
