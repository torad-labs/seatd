import { expect, test } from "bun:test";
import {
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
  trainingReview,
} from "@seatd/gym";
import { cap, on, program, reduce, spec } from "@seatd/program";
import { type CheckObjective, compileProgram, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const TIMEOUT_MS = 30_000;
const SLOT_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const RESERVE_MS = 500;
const EXPECTED_SLOTS = 3;
const BATCH_CAPACITY = 2;
const CAMPAIGN_LIMIT = 4;
const EXTENSION_MAX_CHILDREN = 2;
const EXTENSION_MAX_ACTIONS = 8;
const EXTENSION_MAX_PROPOSALS = 2;

async function waitClosed(daemon: PlainDaemon, runId: string): Promise<Awaited<ReturnType<typeof snapshot>>> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const snap = await snapshot(daemon, runId);
    if (
      snap.endpoint.settled === true &&
      snap.endpoint.isRetiring !== true &&
      snap.cut.phase === "closed" &&
      snap.cut.cleanup !== "pending" &&
      snap.cut.disposition !== "settling"
    ) {
      return snap;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${runId} to close`);
}

async function writePeers(home: string): Promise<{ readonly toolPeer: string; readonly reviewPeer: string }> {
  const toolPeer = `${home}/round-peer.js`;
  await Bun.write(
    toolPeer,
    [
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'graded', fields: { reward: 1 } }) + '\\n');",
      "}",
    ].join("\n"),
  );
  const reviewPeer = `${home}/fake-review-peer.js`;
  await Bun.write(
    reviewPeer,
    [
      "const mode = process.argv[2];",
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  if (mode === 'skip') {",
      "    await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'ReviewSkipped', fields: { status: 'skipped', reason: 'empty-output', detail: 'simulated empty review' } }) + '\\n');",
      "  } else {",
      "    await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'ReviewCompleted', fields: { status: 'completed', evidence: '3/3 slots passed', cause: 'batching aligned', strongestOtherCause: 'easy split', proposedChange: 'no_change', predictedResult: 'hold 3/3', verdict: 'cannot-tell', isNoChange: true } }) + '\\n');",
      "  }",
      "}",
    ].join("\n"),
  );
  return { toolPeer, reviewPeer };
}

function buildSlotPlan(
  home: string,
  toolPeer: string,
): {
  readonly slotTool: ReturnType<typeof cap.program>;
  readonly slotObjective: CheckObjective;
  readonly slotPlan: ProgramPlan;
} {
  const slotTool = cap.program("slotTool", {
    cmd: [process.execPath, toolPeer],
    cwd: home,
    io: "jsonl",
    actions: {
      evaluate: { input: {}, outcomes: { graded: { reward: "number" } } },
    },
  });
  const slotObjective: CheckObjective = {
    caps: [slotTool.declaration],
    action: "slotTool.evaluate",
    timeoutMs: SLOT_TIMEOUT_MS,
    contract: spec({
      scope: "try-slot",
      limit: 1,
      proof: "graded",
      effects: {
        "slotTool.evaluate": { cap: "slotTool", input: {}, outcomes: { graded: { reward: "number" } } },
      },
    }),
  };
  const slotPlan = compileProgram(
    program({
      name: "browser-try-slot",
      caps: [slotTool],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "eval", when: "program.started" }, ({ request }) => request("slotTool.evaluate", {})),
        on({ id: "done", when: "graded" }, ({ stop }) => stop("success")),
      ],
    }),
    slotObjective,
  );
  return { slotTool, slotObjective, slotPlan };
}

function buildCampaignObjective(options: {
  readonly slotTool: ReturnType<typeof cap.program>;
  readonly slotObjective: CheckObjective;
  readonly reviewer: ReturnType<typeof trainingReview>;
  readonly settledPortName: string;
}): CheckObjective {
  return {
    caps: [options.slotTool.declaration, options.reviewer.capability.declaration],
    action: "triesBatch",
    timeoutMs: TIMEOUT_MS,
    contract: spec({
      scope: "campaign",
      limit: CAMPAIGN_LIMIT,
      proof: options.settledPortName,
      emits: { [options.settledPortName]: REVIEW_SETTLED_SHAPE },
      effects: {
        triesBatch: {
          input: { proposal: "string", batch: "string" },
          outcomes: {
            returned: {
              child: "string",
              batchStatus: "string",
              expected: "number",
              success: "number",
              loss: "number",
              graded: "number",
            },
            refused: { reason: "string" },
          },
        },
        "reviewer.audit": {
          cap: "reviewer",
          input: REVIEW_AUDIT_INPUT_SHAPE,
          outcomes: {
            [options.reviewer.completedEvent]: REVIEW_COMPLETED_SHAPE,
            [options.reviewer.skippedEvent]: REVIEW_SKIPPED_SHAPE,
          },
        },
      },
    }),
    extension: {
      maxChildren: EXTENSION_MAX_CHILDREN,
      maxDepth: 1,
      maxActions: EXTENSION_MAX_ACTIONS,
      maxProposals: EXTENSION_MAX_PROPOSALS,
      ports: [
        {
          id: "triesBatch",
          child: options.slotObjective,
          actions: ["slotTool.evaluate"],
          reserveMs: RESERVE_MS,
        },
      ],
    },
  };
}

function buildCampaignPlan(options: {
  readonly home: string;
  readonly reviewPeer: string;
  readonly reviewMode: "complete" | "skip";
  readonly slotTool: ReturnType<typeof cap.program>;
  readonly slotObjective: CheckObjective;
  readonly slotPlan: ProgramPlan;
}): ProgramPlan {
  const batchManifest = verifyBatch(options.slotPlan, {
    version: 1,
    slots: [
      { id: "try-1", subject: "case-1" },
      { id: "try-2", subject: "case-2" },
      { id: "try-3", subject: "case-3" },
    ],
    capacity: BATCH_CAPACITY,
    maxActions: EXPECTED_SLOTS,
    completion: {},
  });
  const reviewer = trainingReview("reviewer", {
    cwd: options.home,
    sealedPaths: [`${options.home}/confirm`],
    runnerCmd: [process.execPath, options.reviewPeer, options.reviewMode],
  });
  const reviewFlow = reviewer.rules({
    when: "returned",
    defaults: { triesPath: `${options.home}/dev-tries.jsonl` },
  });
  return compileProgram(
    program({
      name: `campaign-${options.reviewMode}`,
      caps: [options.slotTool, reviewer.capability],
      initial: { batchWins: 0, ...reviewFlow.initial },
      reducers: [
        reduce({ id: "record-batch", when: "returned" }, { batchWins: "success" }),
        ...reviewFlow.reducers,
      ],
      rules: [
        on({ id: "launch-batch", when: "program.started", attaches: ["triesBatch"] }, ({ attach }) =>
          attach(
            "triesBatch",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(options.slotPlan) },
                batch: { op: "lit", value: JSON.stringify(batchManifest) },
              },
            },
          ),
        ),
        ...reviewFlow.rules,
        on({ id: "finish-round", when: reviewFlow.settledPort.name }, ({ stop }) => stop("success")),
        on({ id: "batch-refused", when: "refused" }, ({ stop }) => stop("failure")),
      ],
    }),
    buildCampaignObjective({
      slotTool: options.slotTool,
      slotObjective: options.slotObjective,
      reviewer,
      settledPortName: reviewFlow.settledPort.name,
    }),
  );
}

test(
  "a parent campaign attaches a multi-slot child batch via BatchRunner and continues whether trainingReview completes or skips",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const { programs } = daemon.host;

    const { toolPeer, reviewPeer } = await writePeers(home);
    const { slotTool, slotObjective, slotPlan } = buildSlotPlan(home, toolPeer);

    for (const reviewMode of ["complete", "skip"] as const) {
      const parentPlan = buildCampaignPlan({
        home,
        reviewPeer,
        reviewMode,
        slotTool,
        slotObjective,
        slotPlan,
      });
      const runId = `campaign-run-${reviewMode}`;
      await programs.run({ id: runId, plan: JSON.parse(JSON.stringify(parentPlan)), subject: "round-4" });
      const settled = await waitClosed(daemon, runId);
      expect(settled.cut.disposition).toBe("success");
      expect(settled.cut.values?.batchWins).toBe(EXPECTED_SLOTS);
      let expectedReviewStatus = "skipped";
      if (reviewMode === "complete") {
        expectedReviewStatus = "completed";
      }
      expect(settled.cut.values?.reviewStatus).toBe(expectedReviewStatus);
    }
  },
  LIMIT_MS,
);
