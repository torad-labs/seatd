import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import type { SignalChange } from "@seatd/signals/types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { compileIsolatedParentPlan } from "./_cross-run-signals.ts";
import { ARCHITECT_CHECKPOINT, ARCHITECT_ROLE, EXPECTED_TRANSFER_GAIN } from "./_cross-run-signals-peer.ts";
import { compileSharedParentChildPlan, compileTransferParentChildPlan } from "./_cross-run-signals-plans.ts";
import { cli, isolated, LIMIT_MS } from "./_program-session.ts";
import { layer2SchemaMatches } from "./_signals.ts";

const PAGE_LIMIT = 32;
const HALF_SHARE = 0.5;
const PICK_CHILD_DECISION = /^pickChild:\d+$/u;

interface SignalRunResult {
  readonly output: unknown;
  readonly childRuns: readonly string[];
}

function linkedChildIds(links: unknown): string[] {
  if (!Array.isArray(links)) {
    return [];
  }
  return links.flatMap((entry) => {
    if (typeof entry === "object" && entry !== null && "child" in entry && typeof entry.child === "string") {
      return [entry.child];
    }
    return [];
  });
}

function batchSlotRunIds(runs: unknown): string[] {
  if (!Array.isArray(runs)) {
    return [];
  }
  return runs.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("batch:"));
}

async function runPlanWithSignals(
  daemon: PlainDaemon,
  options: {
    readonly plan: ProgramPlan;
    readonly subject: string;
    readonly runId: string;
    readonly signalsPath: string;
  },
): Promise<SignalRunResult> {
  const planPath = `${daemon.place.home}/${options.runId}.json`;
  await Bun.write(planPath, JSON.stringify(options.plan));
  const output = await cli(
    daemon.place,
    "run",
    planPath,
    options.subject,
    "--id",
    options.runId,
    "--signals",
    options.signalsPath,
  );
  const childRuns = linkedChildIds(await daemon.host.programs.links({ id: options.runId }));
  return { output, childRuns };
}

function readSignalChanges(
  signalStore: SqliteSignalStore,
  run: string,
  subscriber: string,
): readonly SignalChange[] {
  return signalStore.page({ run, subscriber, revision: 1, after: 0, limit: PAGE_LIMIT }).changes;
}

test(
  "parent choose() decisions earn isolated@1 credit in signals.sqlite from attached child and batch outcomes via --signals",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, { [SEATD_VARIABLE.roles.current]: ARCHITECT_ROLE });
    const { home } = daemon.place;
    const signalsPath = `${home}/isolated-cross-run.sqlite`;

    const launched = await runPlanWithSignals(daemon, {
      plan: compileIsolatedParentPlan(home, { isLearningAllowed: true }),
      subject: "campaign-root",
      runId: "iso-parent",
      signalsPath,
    });
    expect(launched.output).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(launched.childRuns).toHaveLength(2);
    const batchSlots = batchSlotRunIds(await daemon.host.programs.list());
    expect(batchSlots).toHaveLength(2);

    using signalStore = new SqliteSignalStore(signalsPath);
    for (const slotRun of batchSlots) {
      expect(readSignalChanges(signalStore, slotRun, "binding-batchEval")).toMatchObject([
        { kind: "label", rule: "batchOutcome@1", label: "pass", sign: 1 },
        {
          kind: "allocation",
          rule: "batchOutcome@1",
          value: 1,
          recipient: {
            id: "pickBatch:1",
            role: ARCHITECT_ROLE,
            actor: ARCHITECT_ROLE,
            checkpoint: ARCHITECT_CHECKPOINT,
            mode: "model",
          },
        },
      ]);
    }
    expect(readSignalChanges(signalStore, launched.childRuns[1] ?? "", "binding-childEval")).toMatchObject([
      { kind: "label", rule: "childOutcome@1", label: "pass", sign: 1 },
      {
        kind: "allocation",
        rule: "childOutcome@1",
        value: 1,
        recipient: {
          id: expect.stringMatching(PICK_CHILD_DECISION),
          role: ARCHITECT_ROLE,
          checkpoint: ARCHITECT_CHECKPOINT,
          mode: "model",
        },
      },
    ]);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);

test(
  "parent choose() decisions earn shared@1 and transfer@1 credit in signals.sqlite from attached child outcomes via --signals",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, { [SEATD_VARIABLE.roles.current]: ARCHITECT_ROLE });
    const { home } = daemon.place;
    const signalsPath = `${home}/shared-transfer-cross-run.sqlite`;
    const sharedRun = await runPlanWithSignals(daemon, {
      plan: compileSharedParentChildPlan(home),
      subject: "shared-root",
      runId: "shared-parent",
      signalsPath,
    });
    const transferRun = await runPlanWithSignals(daemon, {
      plan: compileTransferParentChildPlan(home),
      subject: "lesson-alpha",
      runId: "transfer-parent",
      signalsPath,
    });
    expect(sharedRun.output).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(transferRun.output).toMatchObject({ cut: { phase: "closed", disposition: "success" } });

    using signalStore = new SqliteSignalStore(signalsPath);
    const sharedAllocations = readSignalChanges(
      signalStore,
      sharedRun.childRuns[0] ?? "",
      "binding-sharedEval",
    ).filter((change) => change.kind === "allocation");
    expect(sharedAllocations).toMatchObject([
      {
        rule: "sharedOutcome@1",
        value: HALF_SHARE,
        recipient: { id: "childRefine:1", checkpoint: ARCHITECT_CHECKPOINT, path: "subject" },
      },
      {
        rule: "sharedOutcome@1",
        value: HALF_SHARE,
        recipient: { id: "parentDraft:1", checkpoint: ARCHITECT_CHECKPOINT, path: "contributor" },
      },
    ]);
    expect(
      readSignalChanges(signalStore, transferRun.childRuns[0] ?? "", "binding-transferPanel"),
    ).toMatchObject([
      { kind: "label", rule: "curriculumGain@1", label: "covered", sign: 1 },
      {
        kind: "allocation",
        rule: "curriculumGain@1",
        value: EXPECTED_TRANSFER_GAIN,
        recipient: {
          id: "pickTransfer:1",
          role: ARCHITECT_ROLE,
          checkpoint: ARCHITECT_CHECKPOINT,
          mode: "model",
        },
      },
    ]);
  },
  LIMIT_MS,
);

test(
  "a non-learning parent choose() decision blocks cross-run child credit with restricted-decision",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources, { [SEATD_VARIABLE.roles.current]: ARCHITECT_ROLE });
    const { home } = daemon.place;
    const signalsPath = `${home}/restricted-cross-run-signals.sqlite`;
    const launched = await runPlanWithSignals(daemon, {
      plan: compileIsolatedParentPlan(home, { isLearningAllowed: false }),
      subject: "restricted-campaign",
      runId: "restricted-parent",
      signalsPath,
    });
    expect(launched.output).toMatchObject({ cut: { phase: "closed", disposition: "success" } });

    using signalStore = new SqliteSignalStore(signalsPath);
    const changes = readSignalChanges(signalStore, launched.childRuns[1] ?? "", "binding-childEval");
    expect(changes).toMatchObject([
      { kind: "exclusion", rule: "childOutcome@1", reason: "restricted-decision", sign: 1 },
    ]);
    expect(changes.filter((change) => change.kind === "allocation")).toEqual([]);
  },
  LIMIT_MS,
);
