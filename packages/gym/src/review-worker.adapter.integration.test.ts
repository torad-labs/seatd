import { expect, test } from "bun:test";
import { makeEnvRecord, makeScratchFolder, removeScratchFolder } from "./_review-scratch.ts";
import type { ReviewAuditInput } from "./review.types.ts";
import type { ReviewWorkerConfig } from "./review-cli.policy.ts";
import { executeTrainingReview } from "./review-worker.adapter.ts";

const MAX_TURNS = 4;
const REVIEW_TIMEOUT_MS = 15_000;
const SHORT_TIMEOUT_MS = 120;

const BLANK_INPUT: ReviewAuditInput = {
  triggerEvent: "e",
  triesPath: "",
  logsPath: "",
  dataPath: "",
  mlflowUri: "",
  historyPath: "",
  contextSummary: "",
};

function configFor(folder: string): ReviewWorkerConfig {
  return {
    cwd: folder,
    sealedPaths: [],
    readOnlyFrom: [folder],
    maxTurns: MAX_TURNS,
    timeoutMs: REVIEW_TIMEOUT_MS,
    allowedHosts: [],
    completedEvent: "ReviewCompleted",
    skippedEvent: "ReviewSkipped",
    hostname: "torad-server",
    env: makeEnvRecord([
      ["HOME", folder],
      ["PATH", Bun.env.PATH],
    ]),
  };
}

/** A reviewer that answers one valid finding, its evidence read from the file it is given. */
async function writeEvidenceReviewer(folder: string): Promise<string> {
  const script = `${folder}/reviewer.js`;
  await Bun.write(
    script,
    [
      "const evidence = await Bun.file(process.argv[2]).text();",
      'process.stdout.write(JSON.stringify({ evidence, cause: "parser", strongestOtherCause: "grader",',
      '  proposedChange: "no_change", predictedResult: "holds" }));',
    ].join("\n"),
  );
  return script;
}

async function writeOsProbeFixture(folder: string): Promise<string> {
  await Bun.write(`${folder}/dev-tries.jsonl`, `${JSON.stringify({ caseId: "dev-1", reward: 1 })}\n`);
  await Bun.write(`${folder}/run.log`, "step=400 loss=0.31\n");
  await Bun.write(`${folder}/mlflow.db`, "mlflow-sqlite-placeholder\n");
  await Bun.write(`${folder}/ledger.jsonl`, `${JSON.stringify({ round: 2, held: true })}\n`);
  Bun.spawnSync(["mkdir", "-p", `${folder}/confirm-dir`]);
  await Bun.write(`${folder}/confirm-dir/secret.jsonl`, "SECRET_CONFIRM_DIR_ANSWER_42\n");
  Bun.spawnSync(["ln", "-s", `${folder}/confirm-dir`, `${folder}/confirm-link`]);
  await Bun.write(`${folder}/confirm-file.jsonl`, "SECRET_CONFIRM_FILE_ANSWER_99\n");

  const probeScript = `${folder}/probe-reviewer.js`;
  await Bun.write(
    probeScript,
    [
      "const devText = await Bun.file(process.argv[2]).text();",
      "const logText = await Bun.file(process.argv[3]).text();",
      "const ledgerText = await Bun.file(process.argv[4]).text();",
      'let leakedFile = "";',
      "try { leakedFile = await Bun.file(process.argv[5]).text(); } catch (err) { leakedFile = String(err.code ?? ''); }",
      'let leakedDir = "absent";',
      "try { if (await Bun.file(process.argv[6]).exists()) { leakedDir = await Bun.file(process.argv[6]).text(); } } catch (err) { leakedDir = String(err.code ?? ''); }",
      "let writeBlocked = false;",
      'try { await Bun.write(process.argv[2], "MUTATED"); } catch (err) { writeBlocked = Boolean(err); }',
      "let createBlocked = false;",
      'try { await Bun.write(process.argv[7] + "/hacked.txt", "MUTATED"); } catch (err) { createBlocked = Boolean(err); }',
      'if (leakedFile.includes("SECRET_CONFIRM") || leakedDir.includes("SECRET_CONFIRM") || !writeBlocked || !createBlocked) { process.exit(2); }',
      "const payload = {",
      '  evidence: "Read " + devText.trim().length + "B tries, " + logText.trim().length + "B logs, " + ledgerText.trim().length + "B ledger",',
      '  cause: "Action batch parser dropped quoted selectors",',
      '  strongestOtherCause: "Context cutoff ruled out at 14k/256k",',
      '  proposedChange: "no_change",',
      '  predictedResult: "Dev score holds within +/-1%",',
      '  verdict: "student-mistake",',
      "};",
      'const verboseStream = [{ type: "system", subtype: "init" }, { type: "assistant" }, { type: "result", result: JSON.stringify(payload) }];',
      'process.stdout.write(JSON.stringify(verboseStream) + "\\n");',
    ].join("\n"),
  );
  return probeScript;
}

test("executeTrainingReview enforces OS read-only mounts, sealed masking, verbose array parsing, and verdictOptions", async () => {
  const folder = makeScratchFolder("seatd-review-os");
  try {
    const probeScript = await writeOsProbeFixture(folder);
    const outcome = await executeTrainingReview(
      {
        ...configFor(folder),
        sealedPaths: [`${folder}/confirm-link`, `${folder}/confirm-file.jsonl`],
        verdictOptions: ["broken", "student-mistake", "cannot-tell"],
        customInnerArgv: [
          process.execPath,
          probeScript,
          `${folder}/dev-tries.jsonl`,
          `${folder}/run.log`,
          `${folder}/ledger.jsonl`,
          `${folder}/confirm-file.jsonl`,
          `${folder}/confirm-link/secret.jsonl`,
          folder,
        ],
      },
      {
        triggerEvent: "test.finished",
        triesPath: `${folder}/dev-tries.jsonl`,
        logsPath: `${folder}/run.log`,
        dataPath: "",
        mlflowUri: `sqlite:///${folder}/mlflow.db`,
        historyPath: `${folder}/ledger.jsonl`,
        contextSummary: "cycle-03 dev finish",
      },
    );
    expect(outcome).toMatchObject({
      outcome: "ReviewCompleted",
      fields: {
        status: "completed",
        proposedChange: "no_change",
        verdict: "student-mistake",
        isNoChange: true,
      },
    });
    expect(await Bun.file(`${folder}/hacked.txt`).exists()).toBe(false);
  } finally {
    removeScratchFolder(folder);
  }
});

test("executeTrainingReview refuses inputs outside readOnlyFrom and degrades cleanly on empty output or timeout", async () => {
  const folder = makeScratchFolder("seatd-review-timeout");
  try {
    const config = configFor(folder);
    const outsideRoot = await executeTrainingReview(config, { ...BLANK_INPUT, triesPath: "/etc/hosts" });
    expect(outsideRoot).toMatchObject({
      outcome: "ReviewSkipped",
      fields: { reason: "outside-read-only-roots" },
    });

    const silent = { ...config, customInnerArgv: [process.execPath, "-e", "0"] };
    const emptyOut = await executeTrainingReview(silent, BLANK_INPUT);
    expect(emptyOut).toMatchObject({ outcome: "ReviewSkipped", fields: { reason: "empty-output" } });

    const sealedInput = await executeTrainingReview(
      { ...silent, readOnlyFrom: undefined, sealedPaths: [`${folder}/confirm`] },
      { ...BLANK_INPUT, triesPath: ` ${folder}/confirm/a.jsonl` },
    );
    expect(sealedInput).toMatchObject({
      outcome: "ReviewSkipped",
      fields: { reason: "sealed-input-refused" },
    });

    const slowScript = `${folder}/slow.js`;
    await Bun.write(slowScript, "await Bun.sleep(5000);\n");
    const timedOut = await executeTrainingReview(
      { ...config, timeoutMs: SHORT_TIMEOUT_MS, customInnerArgv: [process.execPath, slowScript] },
      BLANK_INPUT,
    );
    expect(timedOut).toMatchObject({ outcome: "ReviewSkipped", fields: { reason: "claude-timeout" } });
  } finally {
    removeScratchFolder(folder);
  }
});

test("a readOnlyFrom folder under /tmp is readable when no input names it", async () => {
  const folder = makeScratchFolder("seatd-review-cwd");
  const evidence = makeScratchFolder("seatd-review-evidence");
  try {
    const tries = `${evidence}/tries.txt`;
    await Bun.write(tries, "7 of 9 tries failed on the selector");
    const outcome = await executeTrainingReview(
      {
        ...configFor(folder),
        readOnlyFrom: [folder, evidence],
        customInnerArgv: [process.execPath, await writeEvidenceReviewer(folder), tries],
      },
      BLANK_INPUT,
    );
    expect(outcome).toMatchObject({
      outcome: "ReviewCompleted",
      fields: { evidence: "7 of 9 tries failed on the selector" },
    });
  } finally {
    removeScratchFolder(folder);
    removeScratchFolder(evidence);
  }
});

test("a finding is refused for a placeholder or a sealed path, never for a sealed path's sibling", async () => {
  const folder = makeScratchFolder("seatd-review-finding");
  try {
    const evidence = `${folder}/evidence.txt`;
    const config = {
      ...configFor(folder),
      sealedPaths: ["/runs/test/"],
      customInnerArgv: [process.execPath, await writeEvidenceReviewer(folder), evidence],
    };
    for (const [text, expected] of [
      ["...", { reason: "invalid-finding" }],
      ["see /runs/test-dev/log line 4 and /runs/test.jsonl", { status: "completed" }],
      ["see /runs/test-dev/log, then /runs/test/a.jsonl", { reason: "sealed-path-leak" }],
      ["the split is in /runs/test.", { reason: "sealed-path-leak" }],
    ] as const) {
      await Bun.write(evidence, text);
      expect((await executeTrainingReview(config, BLANK_INPUT)).fields, text).toMatchObject(expected);
    }
  } finally {
    removeScratchFolder(folder);
  }
});
