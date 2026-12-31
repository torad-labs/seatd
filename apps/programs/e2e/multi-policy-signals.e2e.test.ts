import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { buildMultiPolicyRunnerFixture } from "./_multi-policy-signals.ts";
import { cli, isolated, LIMIT_MS } from "./_program-session.ts";
import { layer2SchemaMatches } from "./_signals.ts";
import { buildAttachedSignalsCliFixture } from "./_signals-cli-fixture.ts";

const PAGE_LIMIT = 32;

function firstAttachedChildId(links: unknown): string {
  if (!Array.isArray(links)) {
    return "";
  }
  const [first] = links;
  if (typeof first === "object" && first !== null && "child" in first) {
    return String(first.child);
  }
  return "";
}

function batchSlotRunsOf(runs: unknown): string[] {
  if (!Array.isArray(runs)) {
    return [];
  }
  return runs.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("batch:"));
}

function expectedMultiDecisions(runId: string): unknown[] {
  return [
    {
      actor: "planner",
      selection: {
        run: runId,
        decision: "planStrategy",
        revision: expect.any(Number),
        checkpoint: "planner-ckpt-1",
        option: "deep",
        servedCheckpoint: "planner-ckpt-1",
      },
    },
    {
      actor: "router",
      selection: {
        run: runId,
        decision: "routeExecution",
        revision: expect.any(Number),
        checkpoint: "router-ckpt-2",
        option: "thorough",
        servedCheckpoint: "router-ckpt-2",
      },
    },
    {
      actor: "auditor",
      selection: {
        run: runId,
        decision: "shadowGate",
        revision: expect.any(Number),
        checkpoint: "auditor-shadow-1",
        option: "no",
      },
    },
  ];
}

function readParentAndChildChanges(
  signalsPath: string,
  childRunId: string,
): { readonly parent: readonly unknown[]; readonly child: readonly unknown[] } {
  using runSignals = new SqliteSignalStore(signalsPath);
  const parent = runSignals.page({
    run: "parent-run",
    subscriber: "binding-parentGrader",
    revision: 1,
    after: 0,
    limit: PAGE_LIMIT,
  }).changes;
  const child = runSignals.page({
    run: childRunId,
    subscriber: "binding-childGrader",
    revision: 1,
    after: 0,
    limit: PAGE_LIMIT,
  }).changes;
  return { parent, child };
}

test(
  "multi-policy run auto-executes capability and HTTP model runners and records async shadow answers",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, {
      [SEATD_VARIABLE.roles.current]: "planner,router,auditor",
    });
    const fixture = buildMultiPolicyRunnerFixture(daemon.place.home);
    resources.defer(() => fixture.stopHttpServer());

    const signalsPath = `${daemon.place.home}/multi-policy-signals.sqlite`;
    const runId = "multi-auto-run";
    const reply = await daemon.host.programs.run({
      id: runId,
      plan: JSON.parse(JSON.stringify(fixture.plan)),
      subject: "organism-trial-1",
      signals: signalsPath,
    });
    expect(reply).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    const decisions: unknown = await daemon.host.programs.decisions({ id: runId });
    expect(decisions).toEqual(expectedMultiDecisions(runId));
    expect(await daemon.host.programs.replay({ id: runId })).toMatchObject({
      phase: "closed",
      disposition: "success",
    });

    using signalStore = new SqliteSignalStore(signalsPath);
    const page = signalStore.page({
      run: runId,
      subscriber: "binding-worker",
      revision: 1,
      after: 0,
      limit: PAGE_LIMIT,
    });
    expect(page.changes).toMatchObject([
      { kind: "label", rule: "exec@1", label: "pass", sign: 1 },
      {
        kind: "allocation",
        rule: "exec@1",
        value: 1,
        recipient: { role: "router", actor: "router", checkpoint: "router-ckpt-2" },
      },
      { kind: "label", rule: "ship@1", label: "pass", sign: 1 },
      { kind: "exclusion", rule: "ship@1", reason: "not-model-owned" },
    ]);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);

test(
  "seatd run --signals projects parent and dynamically attached child credit plus token tap metrics",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, {
      [SEATD_VARIABLE.roles.current]: "parent-solver,child-solver,telemetry",
    });
    const { home } = daemon.place;
    const { parentPlanPath } = await buildAttachedSignalsCliFixture(home);
    const runSignalsPath = `${home}/cli-run-signals.sqlite`;

    const runOutput = await cli(
      daemon.place,
      "run",
      parentPlanPath,
      "alpha-subject",
      "--id",
      "parent-run",
      "--signals",
      runSignalsPath,
    );
    expect(runOutput).toMatchObject({ cut: { phase: "closed", disposition: "success" } });

    await daemon.host.programs.subscribe({
      id: "parent-run",
      profile: {
        id: "token-usage",
        revision: 1,
        reader: "telemetry",
        fields: ["phase", "receipt.fields.inputTokens", "receipt.fields.outputTokens"],
        retention: PAGE_LIMIT,
      },
    });
    const deltaPage = await daemon.host.programs.deltas({
      id: "parent-run",
      subscriber: "token-usage",
      revision: 1,
      after: 0,
      limit: PAGE_LIMIT,
    });
    expect(JSON.stringify(deltaPage.deltas)).toContain('"receipt.fields.inputTokens":96');
    expect(JSON.stringify(deltaPage.deltas)).toContain('"receipt.fields.outputTokens":32');

    const childRunId = firstAttachedChildId(await daemon.host.programs.links({ id: "parent-run" }));
    expect(childRunId.startsWith("child:")).toBe(true);
    const recorded = readParentAndChildChanges(runSignalsPath, childRunId);
    expect(recorded.parent).toMatchObject([
      { kind: "label", rule: "parentGrade@1", label: "pass", sign: 1 },
      { kind: "allocation", rule: "parentGrade@1", value: 1, recipient: { role: "parent-solver" } },
    ]);
    expect(recorded.child).toMatchObject([
      { kind: "label", rule: "childGrade@1", label: "pass", sign: 1 },
      { kind: "allocation", rule: "childGrade@1", value: 1, recipient: { role: "child-solver" } },
    ]);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);

test(
  "seatd batch --signals automatically records causal credit across all batch slots and descendants",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, {
      [SEATD_VARIABLE.roles.current]: "parent-solver,child-solver",
    });
    const { home } = daemon.place;
    const { parentPlanPath, batchManifestPath } = await buildAttachedSignalsCliFixture(home);
    const batchSignalsPath = `${home}/cli-batch-signals.sqlite`;

    const batchOutput = await cli(
      daemon.place,
      "batch",
      parentPlanPath,
      batchManifestPath,
      "--id",
      "wave-run",
      "--signals",
      batchSignalsPath,
    );
    expect(batchOutput).toMatchObject({ status: "complete", counts: { success: 2 } });

    const batchSlots = batchSlotRunsOf(await daemon.host.programs.list());
    expect(batchSlots).toHaveLength(2);

    using batchSignals = new SqliteSignalStore(batchSignalsPath);
    for (const slotRun of batchSlots) {
      const slotPage = batchSignals.page({
        run: slotRun,
        subscriber: "binding-parentGrader",
        revision: 1,
        after: 0,
        limit: PAGE_LIMIT,
      });
      expect(slotPage.changes).toMatchObject([
        { kind: "label", rule: "parentGrade@1", label: "pass", sign: 1 },
        {
          kind: "allocation",
          rule: "parentGrade@1",
          value: 1,
          recipient: { role: "parent-solver", checkpoint: "parent-jev-1" },
        },
      ]);
    }
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);
