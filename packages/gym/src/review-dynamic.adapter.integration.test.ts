import { expect, test } from "bun:test";
import { type Controller, on, port, program, type Subscription } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { evalExpr } from "@seatd/program/expr-eval";
import { compileProgram, type ProgramPlan, verifyReactions } from "@seatd/program/reactions";
import {
  BLANK_DYNAMIC_INPUT,
  createDynamicJobWorkspace,
  makeDynamicBaseWorkerConfig,
  runJobProbeTurn,
  runJsonlAndStdioProbes,
  writeDynamicProbeScript,
  writeFakeClaudeSpliceLauncher,
} from "./_review-dynamic-fixtures.ts";
import { makeScratchFolder, removeScratchFolder } from "./_review-scratch.ts";
import { trainingReview } from "./gym.ts";
import { executeTrainingReview } from "./review-worker.adapter.ts";

const RULE_BUDGET = 4;
const REVIEW_TIMEOUT_MS = 15_000;

function compileDynamicExprReviewPlan(folder: string): {
  readonly compiled: ProgramPlan;
  readonly argv: readonly string[];
} {
  const scoredPort = port("dev.scored", {
    summaryPath: "string",
    readingsDir: "string",
    segmentConfirmDir: "string",
  });
  const reviewer = trainingReview("reviewer", {
    cwd: expr.state("scoresDir"),
    sealedPaths: [`${folder}/static-confirm`, expr.state("casesDir")],
    readOnlyFrom: [expr.state("scoresDir"), expr.event("readingsDir")],
    verdictOptions: ["continue", "broken"],
  });
  let argv: readonly string[] = [];
  if (reviewer.capability.declaration.kind !== "service") {
    ({ argv } = reviewer.capability.declaration.endpoint.template);
  }
  const wired = reviewer.rules({
    when: scoredPort,
    sealedPaths: [expr.event("segmentConfirmDir")],
    payload: { triesPath: expr.event("summaryPath") },
    reads: { logsPath: "readingsFile", contextSummary: "about" },
  });
  const compiled = compileProgram(
    program({
      name: "dynamic-review-campaign",
      limit: RULE_BUDGET,
      timeoutMs: REVIEW_TIMEOUT_MS,
      caps: [reviewer.capability],
      emits: { [scoredPort.name]: scoredPort.schema },
      initial: { scoresDir: "", casesDir: "", readingsFile: "", about: "", ...wired.initial },
      reducers: [...wired.reducers],
      rules: [
        on({ id: "kickoff", when: "program.started", emits: [scoredPort.name] }, ({ emit }) =>
          emit(scoredPort.name, {
            payload: {
              summaryPath: expr.lit(`${folder}/job-9/scores/summary.jsonl`),
              readingsDir: expr.lit(`${folder}/job-9/readings`),
              segmentConfirmDir: expr.lit(`${folder}/job-9/out-confirm`),
            },
          }),
        ),
        ...wired.rules,
        on({ id: "finish", when: wired.settledPort.name }, ({ stop }) => stop("success")),
      ],
    }),
  );
  return { compiled, argv };
}

interface DynamicAuditEvaluation {
  readonly reads: readonly string[];
  readonly cwd: unknown;
  readonly sealedPaths: unknown;
  readonly readOnlyFrom: unknown;
  readonly triesPath: unknown;
}

function isCompiledController(entry: Subscription | Controller | undefined): entry is Controller {
  return entry !== undefined && typeof entry.intent !== "string";
}

function evaluateDynamicAuditPayload(compiled: ProgramPlan, folder: string): DynamicAuditEvaluation {
  const startAudit = compiled.bank["dev.scored"];
  if (!isCompiledController(startAudit) || startAudit.intent.kind !== "request") {
    throw new Error("Expected request intent on dev.scored");
  }
  const scope = {
    state: {
      scoresDir: `${folder}/job-9/scores`,
      casesDir: `${folder}/job-9/cases`,
      readingsFile: `${folder}/job-9/readings/seg.log`,
      about: "segment-2",
    },
    event: {
      summaryPath: `${folder}/job-9/scores/summary.jsonl`,
      readingsDir: `${folder}/job-9/readings`,
      segmentConfirmDir: `${folder}/job-9/out-confirm`,
    },
  };
  const payloadMap = new Map(Object.entries(startAudit.intent.payload ?? {}));
  return {
    reads: startAudit.reads ?? [],
    cwd: evalExpr(payloadMap.get("cwd") ?? expr.lit(""), scope),
    sealedPaths: evalExpr(payloadMap.get("sealedPaths") ?? expr.lit([]), scope),
    readOnlyFrom: evalExpr(payloadMap.get("readOnlyFrom") ?? expr.lit([]), scope),
    triesPath: evalExpr(payloadMap.get("triesPath") ?? expr.lit(""), scope),
  };
}

test("trainingReview and reviewer.rules lower runtime state and event Expr paths for cwd, sealedPaths, and readOnlyFrom", () => {
  const folder = makeScratchFolder("seatd-review-expr-rules");
  try {
    const { compiled, argv } = compileDynamicExprReviewPlan(folder);
    expect(argv).toContain("--sealed");
    expect(argv).toContain(`${folder}/static-confirm`);
    expect(argv).not.toContain("--cwd");
    expect(verifyReactions(JSON.parse(JSON.stringify(compiled)), compiled.objective)).toEqual(compiled);
    expect(compiled.subscriptions["dev.scored"]).toBe("dynamic-review-campaign");

    const evaluated = evaluateDynamicAuditPayload(compiled, folder);
    expect(evaluated.reads).toEqual(
      expect.arrayContaining(["scoresDir", "casesDir", "readingsFile", "about"]),
    );
    expect(evaluated.cwd).toBe(`${folder}/job-9/scores`);
    expect(evaluated.sealedPaths).toEqual([`${folder}/job-9/cases`, `${folder}/job-9/out-confirm`]);
    expect(evaluated.readOnlyFrom).toEqual([`${folder}/job-9/scores`, `${folder}/job-9/readings`]);
    expect(evaluated.triesPath).toBe(`${folder}/job-9/scores/summary.jsonl`);

    expect(() => trainingReview("bad-cwd", { cwd: "relative/dir", sealedPaths: ["/abs"] })).toThrow(
      "trainingReview requires an absolute cwd",
    );
    expect(() =>
      trainingReview("bad-lit-expr", { cwd: expr.lit("relative/dir"), sealedPaths: ["/abs"] }),
    ).toThrow("trainingReview requires an absolute cwd");
    expect(() => trainingReview("missing-all", {}).rules({ when: "done" })).toThrow(
      "trainingReview requires an absolute cwd or runtime cwd expression",
    );
  } finally {
    removeScratchFolder(folder);
  }
});

test("executeTrainingReview enforces per-invocation runtime cwd, readOnlyFrom, and unioned static+dynamic sealedPaths", async () => {
  const folder = makeScratchFolder("seatd-review-dynamic");
  try {
    const staticConfirmDir = `${folder}/static-confirm`;
    const binDir = `${folder}/bin`;
    Bun.spawnSync(["mkdir", "-p", staticConfirmDir, binDir]);
    const staticSecretFile = `${staticConfirmDir}/global.jsonl`;
    await Bun.write(staticSecretFile, "SEALED_ROW_GLOBAL_11\n");
    const jobOne = await createDynamicJobWorkspace(folder, "job-one", { secretToken: "SEALED_ROW_ONE" });
    const jobTwo = await createDynamicJobWorkspace(folder, "job-two", { secretToken: "SEALED_ROW_TWO" });
    const probeScript = await writeDynamicProbeScript(binDir, staticSecretFile);
    const baseConfig = makeDynamicBaseWorkerConfig(folder, staticConfirmDir);

    const first = await runJobProbeTurn(baseConfig, probeScript, {
      binDir,
      expectedSuffix: "/job-one/scores",
      job: jobOne,
    });
    expect(first).toMatchObject({ outcome: "ReviewCompleted", fields: { verdict: "continue" } });
    expect(String(first.fields.evidence)).toContain("readings-job-one");

    const second = await runJobProbeTurn(baseConfig, probeScript, {
      binDir,
      expectedSuffix: "/job-two/scores",
      job: jobTwo,
    });
    expect(second).toMatchObject({ outcome: "ReviewCompleted", fields: { verdict: "continue" } });
    expect(String(second.fields.evidence)).toContain("readings-job-two");

    for (const badInput of [
      { ...BLANK_DYNAMIC_INPUT, cwd: "relative/scores", readOnlyFrom: [jobOne.scoresDir] },
      { ...BLANK_DYNAMIC_INPUT, cwd: jobOne.scoresDir, sealedPaths: ["relative/confirm"] },
      { ...BLANK_DYNAMIC_INPUT, cwd: jobOne.scoresDir, sealedPaths: [""] },
      { ...BLANK_DYNAMIC_INPUT, cwd: jobOne.scoresDir, readOnlyFrom: [`${jobOne.scoresDir}\0bad`] },
    ]) {
      expect(await executeTrainingReview(baseConfig, badInput)).toMatchObject({
        outcome: "ReviewSkipped",
        fields: { reason: "invalid-config" },
      });
    }
  } finally {
    removeScratchFolder(folder);
  }
});

test("review-worker --jsonl and piped stdio apply runtime cwd, readOnlyFrom, and unioned sealedPaths per request", async () => {
  const folder = makeScratchFolder("seatd-review-jsonl-dyn");
  try {
    const staticConfirmDir = `${folder}/static-confirm`;
    const binDir = `${folder}/bin`;
    Bun.spawnSync(["mkdir", "-p", staticConfirmDir, binDir]);
    const staticSecretFile = `${staticConfirmDir}/global.jsonl`;
    await Bun.write(staticSecretFile, "SEALED_ROW_STATIC_99\n");
    await writeFakeClaudeSpliceLauncher(binDir, staticSecretFile);
    const jobOne = await createDynamicJobWorkspace(folder, "job-a", { secretToken: "SEALED_ROW_A" });
    const jobTwo = await createDynamicJobWorkspace(folder, "job-b", { secretToken: "SEALED_ROW_B" });

    const { jsonlExit, replies, stdioExit, stdioReply } = await runJsonlAndStdioProbes({
      folder,
      staticConfirmDir,
      binDir,
      jobOne,
      jobTwo,
    });
    const expectedReplyCount = 3;
    expect(jsonlExit).toBe(0);
    expect(stdioExit).toBe(0);
    expect(replies).toHaveLength(expectedReplyCount);
    expect(replies[0]).toMatchObject({ id: "req-a", outcome: "ReviewCompleted" });
    expect(JSON.stringify(replies[0])).toContain("/job-a/scores");
    expect(replies[1]).toMatchObject({
      id: "req-bad",
      outcome: "ReviewSkipped",
      fields: { reason: "invalid-config" },
    });
    expect(replies[2]).toMatchObject({ id: "req-b", outcome: "ReviewCompleted" });
    expect(JSON.stringify(replies[2])).toContain("/job-b/scores");
    expect(stdioReply).toMatchObject({ outcome: "ReviewCompleted", fields: { verdict: "continue" } });
    expect(JSON.stringify(stdioReply)).toContain("/job-a/scores");
  } finally {
    removeScratchFolder(folder);
  }
});
