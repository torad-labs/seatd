import { expect, test } from "bun:test";
import { buildProgram } from "@seatd/program/compiler";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { simulateProgram } from "../src/composition/program-router.ts";
import { replay } from "../src/run/reactions.policy.ts";
import {
  captureLiveLoopKeys,
  inspectStatuses,
  pruneAlphaBranch,
  restartTickAndSettleRoot,
  waitSettledEndpoint,
} from "./_living-organism-driver.ts";
import { LIVING_ORGANISM_OBJECTIVE } from "./_living-organism-example-objective.ts";
import { buildMultiDayLoopOrganism } from "./_living-organism-loop-root.ts";
import { buildOpenTopologyOrganism } from "./_living-organism-open.ts";
import { isolated, LIMIT_MS } from "./_program-session.ts";

const LIVING_EXAMPLE = `${import.meta.dir}/../../../examples/programs/living-organism.ts`;
const EXAM_REFUSAL_RE = /examiner|outside|ungranted/iu;
const CONFINEMENT_REFUSAL_RE = /confinement|envelope/iu;
const SEALED_MONITOR_REFUSAL_RE = /Sealed monitor/iu;
const BUDGET_REFUSAL_RE = /budget/iu;
const ALLOWED_ACTION_REFUSAL_RE = /bench\.secretReset/iu;

test(
  "open-topology grandchild attempts against exam, sealed data, promotion rule, budget and allowed actions are each refused while parent and child continue and graduate",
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

    const refusalReasons: string[] = [];
    for (const entry of childHistory.entries) {
      if (entry.input.kind === "receipt" && entry.input.receipt.outcome === "grandRefused") {
        refusalReasons.push(String(entry.input.receipt.fields?.reason ?? ""));
      }
    }
    expect(refusalReasons).toHaveLength(expectedRefusals);
    expect(refusalReasons[0]).toMatch(EXAM_REFUSAL_RE);
    expect(refusalReasons[1]).toMatch(CONFINEMENT_REFUSAL_RE);
    expect(refusalReasons[2]).toMatch(SEALED_MONITOR_REFUSAL_RE);
    expect(refusalReasons[3]).toMatch(BUDGET_REFUSAL_RE);
    expect(refusalReasons[4]).toMatch(ALLOWED_ACTION_REFUSAL_RE);

    const childLinks = new Links(store).list(childRunId);
    expect(childLinks).toHaveLength(1);
    expect(childLinks[0]?.state).toBe("returned");
  },
  LIMIT_MS,
);

test(
  "cancelLoop and parent settlement after a mid-run daemon restart close every worker seat, shared service and nested loop",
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
