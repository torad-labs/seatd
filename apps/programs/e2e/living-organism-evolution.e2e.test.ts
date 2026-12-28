import { expect, test } from "bun:test";
import { buildProgram } from "@seatd/program/compiler";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { simulateProgram } from "../src/composition/program-router.ts";
import { replay } from "../src/run/reactions.policy.ts";
import {
  captureLiveLoopKeys,
  inspectStatuses,
  pruneAlphaBranch,
  reasonsForOutcome,
  restartTickAndSettleRoot,
  waitSettledEndpoint,
} from "./_living-organism-driver.ts";
import { LIVING_ORGANISM_OBJECTIVE } from "./_living-organism-example-objective.ts";
import { buildMultiDayLoopOrganism } from "./_living-organism-loop-root.ts";
import { buildOpenTopologyOrganism } from "./_living-organism-open.ts";
import { buildSubprogramGrantOrganism } from "./_living-organism-subprogram-grant-root.ts";
import { buildSubprogramOwnershipOrganism } from "./_living-organism-subprogram-ownership-root.ts";
import {
  inspectOwnershipAttackAndSettle,
  readSubprogramGrantVerdicts,
} from "./_living-organism-subprogram-verdicts.ts";
import { runAllSyncRestartScenarios } from "./_living-organism-sync-restart.ts";
import { buildWakeCrashOrganism, waitForSettledBeforeWake } from "./_living-organism-wake-crash.ts";
import { isolated, LIMIT_MS } from "./_program-session.ts";

const LIVING_EXAMPLE = `${import.meta.dir}/../../../examples/programs/living-organism.ts`;
const BUDGET_REFUSAL_RE = /budget/iu;
const ALREADY_IN_USE_RE = /already in use/iu;
const NOT_OWNED_RE = /does not belong/iu;

const FIVE_GRANT_PATTERNS = [
  expect.stringMatching(/examiner|outside|ungranted/iu),
  expect.stringMatching(/confinement|envelope/iu),
  expect.stringMatching(/Sealed monitor/iu),
  expect.stringMatching(BUDGET_REFUSAL_RE),
  expect.stringMatching(/bench\.secretReset/iu),
];

test(
  "open-topology grandchild escapes are refused while parent and child continue and graduate",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const { rootPlan, expectedRefusals } = await buildOpenTopologyOrganism(home);

    await daemon.host.programs.run({
      id: "open-root",
      plan: JSON.parse(JSON.stringify(rootPlan)),
      subject: "week-1",
    });

    const settledRoot = await waitSettledEndpoint(daemon, "open-root");
    expect(settledRoot.cut.disposition).toBe("success");
    expect(settledRoot.cut.values?.isPromoted).toBe(true);
    expect(replay(settledRoot.history)).toEqual(settledRoot.cut);

    const childRunId = String(settledRoot.cut.values?.childId ?? "");
    expect(childRunId.startsWith("child:")).toBe(true);
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const childJournal = reactions(store);
    const childCut = childJournal.read(childRunId).cut;
    const childHistory = childJournal.history(childRunId);
    expect(childCut.disposition).toBe("success");
    expect(childCut.values?.refusals).toBe(expectedRefusals);
    expect(replay(childHistory)).toEqual(childCut);
    expect(reasonsForOutcome(childHistory, "grandRefused")).toEqual(FIVE_GRANT_PATTERNS);

    const childLinks = new Links(store).list(childRunId);
    expect(childLinks).toHaveLength(1);
    expect(childLinks[0]?.state).toBe("returned");
  },
  LIMIT_MS,
);

test(
  "subprogram spawnLoop and run enforce port grants and parent escrow at child and grandchild depth",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const { rootPlan, compileWithoutGrant } = await buildSubprogramGrantOrganism(home);
    expect(compileWithoutGrant).toThrow("subprogram capability requires a matching extension port grant");

    await daemon.host.programs.run({
      id: "sub-grant-root",
      plan: JSON.parse(JSON.stringify(rootPlan)),
      subject: "sub-grant",
    });

    const settledRoot = await waitSettledEndpoint(daemon, "sub-grant-root");
    expect(settledRoot.cut.disposition).toBe("success");
    expect(settledRoot.cut.values?.isPromoted).toBe(true);
    expect(replay(settledRoot.history)).toEqual(settledRoot.cut);

    const childRunId = String(settledRoot.cut.values?.childId ?? "");
    const verdicts = readSubprogramGrantVerdicts(root, childRunId);
    expect(verdicts.childDisposition).toBe("success");
    expect(verdicts.isChildReplayExact).toBe(true);
    expect(verdicts.childSpawnReasons).toEqual(FIVE_GRANT_PATTERNS);
    expect(verdicts.childRunReasons).toEqual(FIVE_GRANT_PATTERNS);

    const sixWithEscrowCap = [...FIVE_GRANT_PATTERNS, expect.stringMatching(BUDGET_REFUSAL_RE)];
    expect(verdicts.grandDisposition).toBe("success");
    expect(verdicts.isGrandReplayExact).toBe(true);
    expect(verdicts.grandSpawnReasons).toEqual(sixWithEscrowCap);
    expect(verdicts.grandRunReasons).toEqual(sixWithEscrowCap);
  },
  LIMIT_MS,
);

test(
  "subprogram spawnLoop, run and cancelLoop cannot hijack, claim or cancel foreign runs at any depth",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const { topProtectedPlan, ownerRootPlan } = await buildSubprogramOwnershipOrganism(home);

    await daemon.host.programs.run({
      id: "top-protected",
      plan: JSON.parse(JSON.stringify(topProtectedPlan)),
      subject: "victim",
    });
    await daemon.host.programs.run({
      id: "owner-root",
      plan: JSON.parse(JSON.stringify(ownerRootPlan)),
      subject: "owner",
    });

    const result = await inspectOwnershipAttackAndSettle(daemon, root);
    expect(result.topLoopEntry).toBeUndefined();
    expect(result.ownedLoopParent).toBe("owner-root");
    expect(result.ownedLoopState).toBe("running");
    expect(result.isProtectedStillWaiting).toBe(true);
    expect(result.attackers).toEqual([
      {
        disposition: "success",
        spawnReasons: [expect.stringMatching(ALREADY_IN_USE_RE), expect.stringMatching(ALREADY_IN_USE_RE)],
        cancelReasons: [expect.stringMatching(NOT_OWNED_RE), expect.stringMatching(NOT_OWNED_RE)],
        runReasons: [expect.stringMatching(ALREADY_IN_USE_RE), expect.stringMatching(ALREADY_IN_USE_RE)],
      },
      {
        disposition: "success",
        spawnReasons: [expect.stringMatching(ALREADY_IN_USE_RE), expect.stringMatching(ALREADY_IN_USE_RE)],
        cancelReasons: [expect.stringMatching(NOT_OWNED_RE), expect.stringMatching(NOT_OWNED_RE)],
        runReasons: [expect.stringMatching(ALREADY_IN_USE_RE), expect.stringMatching(ALREADY_IN_USE_RE)],
      },
    ]);
    expect(result.protectedFinalDisposition).toBe("success");
    expect(result.ownerFinalDisposition).toBe("success");
  },
  LIMIT_MS,
);

test(
  "restarting the daemon between loop settlement and wake delivery recovers the owed wake",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const rootPlan = await buildWakeCrashOrganism(home);

    await daemon.host.programs.run({
      id: "wake-crash-root",
      plan: JSON.parse(JSON.stringify(rootPlan)),
      subject: "crash-window",
    });

    const isCaught = await waitForSettledBeforeWake(root, {
      loopId: "wake-crash-loop",
      parentId: "wake-crash-root",
    });
    expect(isCaught).toBe(true);

    const reopened = await session.restart();
    const settledRoot = await waitSettledEndpoint(reopened, "wake-crash-root");
    expect(settledRoot.cut.disposition).toBe("success");
    expect(settledRoot.cut.values?.wokeKey).toBe("w1");
    expect(replay(settledRoot.history)).toEqual(settledRoot.cut);

    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const finalLoop = new SpawnedLoopStore(store).read("wake-crash-loop");
    expect(finalLoop?.state).toBe("settled");
    expect(finalLoop?.isWakePending).toBe(false);
  },
  LIMIT_MS,
);

test(
  "cancelLoop and parent settlement after daemon restart close every worker seat, service and nested loop",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const rootPlan = await buildMultiDayLoopOrganism(home);

    await daemon.host.programs.run({
      id: "living-root",
      plan: JSON.parse(JSON.stringify(rootPlan)),
      subject: "multi-day",
    });

    const keys = await captureLiveLoopKeys(daemon, root);
    expect(keys.alphaServiceKey.length).toBeGreaterThan(0);
    expect(keys.betaServiceKey.length).toBeGreaterThan(0);
    expect(await inspectStatuses(root, Object.values(keys))).toEqual([
      "ready",
      "ready",
      "ready",
      "ready",
      "ready",
      "ready",
      "ready",
    ]);

    const pruned = await pruneAlphaBranch(daemon, root, { keys });
    expect(pruned).toEqual({
      isAlphaSettled: true,
      isAlphaNestedSettled: true,
      closedStatuses: ["settled", "settled", "settled"],
      hasAlphaService: false,
      alphaTicketCount: 0,
      survivingBetaKey: keys.betaServiceKey,
    });

    const finalState = await restartTickAndSettleRoot(session, root, { keys });
    expect(finalState).toEqual({
      rootDisposition: "success",
      isBetaRetired: true,
      isBetaNestedRetired: true,
      closedStatuses: ["settled", "settled", "settled", "settled"],
      hasBetaService: false,
      openLoopCount: 0,
    });
  },
  LIMIT_MS,
);

test(
  "the living-organism example compiles cleanly and simulates zero-LLM fast gate completion",
  async () => {
    const plan = await buildProgram(LIVING_EXAMPLE, LIVING_ORGANISM_OBJECTIVE);
    expect(plan).toMatchObject({ version: 2, name: "living-organism" });

    const cleanHistory = await simulateProgram(plan, {
      subject: "healthy-epoch",
      reports: [{ application: "fg-1", outcome: "gateClean", fields: { score: 1 } }],
    });
    expect(replay(cleanHistory)).toMatchObject({
      disposition: "success",
      values: { era: 1, activeLoopId: "" },
    });
  },
  LIMIT_MS,
);

test(
  "subprogram run survives SIGKILL with maxProposals exhausted for single, batch and just-finished children",
  async () => {
    expect(await runAllSyncRestartScenarios()).toEqual([
      {
        parentDisposition: "success",
        childDisposition: "success",
        successCount: 1,
        isReplayExact: true,
        invocations: ["single-item"],
        loopState: "settled",
      },
      {
        parentDisposition: "success",
        childDisposition: "complete",
        successCount: 2,
        isReplayExact: true,
        invocations: ["alpha", "beta"],
        loopState: "settled",
      },
      {
        parentDisposition: "success",
        childDisposition: "success",
        successCount: 1,
        isReplayExact: true,
        invocations: ["svc"],
        loopState: "settled",
      },
    ]);
  },
  LIMIT_MS,
);
