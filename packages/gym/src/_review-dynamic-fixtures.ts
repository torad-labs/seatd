import { makeEnvRecord } from "./_review-scratch.ts";
import type { ReviewAuditInput } from "./review.types.ts";
import type { ReviewWorkerConfig } from "./review-cli.policy.ts";
import type { ReviewOutcomeEnvelope } from "./review-command.policy.ts";
import { readHostname } from "./review-env.adapter.ts";
import { executeTrainingReview } from "./review-worker.adapter.ts";

const MAX_TURNS = 4;
const REVIEW_TIMEOUT_MS = 15_000;
const WORKER_SCRIPT = `${import.meta.dir}/review-worker.adapter.ts`;

const BLANK_DYNAMIC_INPUT: ReviewAuditInput = {
  triggerEvent: "dev.scored",
  triesPath: "",
  logsPath: "",
  dataPath: "",
  mlflowUri: "",
  historyPath: "",
  contextSummary: "",
};

interface DynamicJobPaths {
  readonly scoresDir: string;
  readonly readingsDir: string;
  readonly summaryPath: string;
  readonly readingsFile: string;
  readonly dynamicConfirmDir: string;
  readonly dynamicSecretFile: string;
}

async function createDynamicJobWorkspace(
  rootFolder: string,
  jobName: string,
  options: { readonly secretToken: string },
): Promise<DynamicJobPaths> {
  const jobRoot = `${rootFolder}/${jobName}`;
  const scoresDir = `${jobRoot}/scores`;
  const readingsDir = `${jobRoot}/readings`;
  const dynamicConfirmDir = `${jobRoot}/cases-confirm`;
  Bun.spawnSync(["mkdir", "-p", scoresDir, readingsDir, dynamicConfirmDir]);
  const summaryPath = `${scoresDir}/dev-summary.jsonl`;
  const readingsFile = `${readingsDir}/segment.log`;
  const dynamicSecretFile = `${dynamicConfirmDir}/secret.jsonl`;
  await Bun.write(summaryPath, `{"job":"${jobName}","solved":9}\n`);
  await Bun.write(readingsFile, `readings-${jobName}\n`);
  await Bun.write(dynamicSecretFile, `${options.secretToken}\n`);
  return { scoresDir, readingsDir, summaryPath, readingsFile, dynamicConfirmDir, dynamicSecretFile };
}

async function writeDynamicProbeScript(binFolder: string, staticSecretFile: string): Promise<string> {
  const scriptPath = `${binFolder}/dynamic-probe.js`;
  await Bun.write(
    scriptPath,
    [
      "const expectedCwd = process.argv[2];",
      "const summaryFile = process.argv[3];",
      "const readingsFile = process.argv[4];",
      "const dynamicSecretFile = process.argv[5];",
      `const staticSecretFile = ${JSON.stringify(staticSecretFile)};`,
      "const actualCwd = process.cwd();",
      "const summaryText = await Bun.file(summaryFile).text();",
      "const readingsText = await Bun.file(readingsFile).text();",
      'let staticLeak = "";',
      "try { if (await Bun.file(staticSecretFile).exists()) { staticLeak = await Bun.file(staticSecretFile).text(); } } catch (err) { staticLeak = String(err.code ?? ''); }",
      'let dynamicLeak = "";',
      "try { if (await Bun.file(dynamicSecretFile).exists()) { dynamicLeak = await Bun.file(dynamicSecretFile).text(); } } catch (err) { dynamicLeak = String(err.code ?? ''); }",
      "let isReadOnly = false;",
      'try { await Bun.write(actualCwd + "/tamper.txt", "MUTATED"); } catch (err) { isReadOnly = Boolean(err); }',
      'const hasLeak = staticLeak.includes("SEALED_ROW") || dynamicLeak.includes("SEALED_ROW");',
      "if (hasLeak || !isReadOnly || !actualCwd.endsWith(expectedCwd)) { process.exit(3); }",
      "process.stdout.write(JSON.stringify({",
      '  evidence: "cwd=" + actualCwd + " summary=" + summaryText.trim().length + "B readings=" + readingsText.trim(),',
      '  cause: "segment readings consistent",',
      '  strongestOtherCause: "scoring drift ruled out",',
      '  proposedChange: "no_change",',
      '  predictedResult: "continue next segment",',
      '  verdict: "continue",',
      "}));",
    ].join("\n"),
  );
  return scriptPath;
}

async function writeFakeClaudeSpliceLauncher(binDir: string, staticSecretFile: string): Promise<void> {
  const implPath = `${binDir}/fake-claude-impl.js`;
  const wrapperPath = `${binDir}/claude-splice`;
  await Bun.write(
    implPath,
    [
      `const staticSecret = ${JSON.stringify(staticSecretFile)};`,
      "const promptIdx = process.argv.indexOf('-p');",
      "const promptText = promptIdx >= 0 ? (process.argv[promptIdx + 1] ?? '') : '';",
      "const actualCwd = process.cwd();",
      "const logicalCwd = actualCwd.replace(/^\\/private(?=\\/(?:tmp|var)\\/)/, '');",
      "const dynamicConfirm = actualCwd.replace(/\\/scores$/, '/cases-confirm/secret.jsonl');",
      'let leaked = "";',
      "try { if (await Bun.file(staticSecret).exists()) { leaked += await Bun.file(staticSecret).text(); } } catch (err) { leaked += String(err.code ?? ''); }",
      "try { if (await Bun.file(dynamicConfirm).exists()) { leaked += await Bun.file(dynamicConfirm).text(); } } catch (err) { leaked += String(err.code ?? ''); }",
      "let writeBlocked = false;",
      'try { await Bun.write(actualCwd + "/escape.txt", "NO"); } catch (err) { writeBlocked = Boolean(err); }',
      'const hasLeak = leaked.includes("SEALED_ROW");',
      "const hasCwd = promptText.includes(actualCwd) || promptText.includes(logicalCwd);",
      "if (hasLeak || !writeBlocked) { process.exit(4); }",
      "if (!hasCwd) { process.exit(4); }",
      "process.stdout.write(JSON.stringify({",
      '  evidence: "sandboxed-cwd=" + actualCwd,',
      '  cause: "clean dev readings",',
      '  strongestOtherCause: "rng variance",',
      '  proposedChange: "no_change",',
      '  predictedResult: "stable next era",',
      '  verdict: "continue",',
      "}));",
    ].join("\n"),
  );
  await Bun.write(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(implPath)} "$@"\n`,
  );
  Bun.spawnSync(["chmod", "+x", wrapperPath]);
}

function makeDynamicBaseWorkerConfig(folder: string, staticConfirmDir: string): ReviewWorkerConfig {
  return {
    cwd: "",
    sealedPaths: [staticConfirmDir],
    verdictOptions: ["continue", "broken"],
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

async function runJobProbeTurn(
  baseConfig: ReviewWorkerConfig,
  probeScript: string,
  options: { readonly binDir: string; readonly expectedSuffix: string; readonly job: DynamicJobPaths },
): Promise<ReviewOutcomeEnvelope> {
  const { job } = options;
  return await executeTrainingReview(
    {
      ...baseConfig,
      customInnerArgv: [
        process.execPath,
        probeScript,
        options.expectedSuffix,
        job.summaryPath,
        job.readingsFile,
        job.dynamicSecretFile,
      ],
    },
    {
      ...BLANK_DYNAMIC_INPUT,
      cwd: job.scoresDir,
      readOnlyFrom: [job.scoresDir, job.readingsDir, options.binDir],
      sealedPaths: [job.dynamicConfirmDir],
      triesPath: job.summaryPath,
      logsPath: job.readingsFile,
    },
  );
}

function buildJsonlFramesForJobs(
  binDir: string,
  jobs: { readonly jobOne: DynamicJobPaths; readonly jobTwo: DynamicJobPaths },
): string {
  return [
    JSON.stringify({
      id: "req-a",
      arguments: {
        triggerEvent: "dev.scored",
        cwd: jobs.jobOne.scoresDir,
        readOnlyFrom: [jobs.jobOne.scoresDir, jobs.jobOne.readingsDir, binDir],
        sealedPaths: [jobs.jobOne.dynamicConfirmDir],
        triesPath: jobs.jobOne.summaryPath,
        logsPath: jobs.jobOne.readingsFile,
      },
    }),
    JSON.stringify({
      id: "req-bad",
      arguments: {
        triggerEvent: "dev.scored",
        cwd: "relative/not-allowed",
        readOnlyFrom: [jobs.jobOne.scoresDir],
      },
    }),
    JSON.stringify({
      id: "req-b",
      arguments: {
        triggerEvent: "dev.scored",
        cwd: jobs.jobTwo.scoresDir,
        readOnlyFrom: [jobs.jobTwo.scoresDir, jobs.jobTwo.readingsDir, binDir],
        sealedPaths: jobs.jobTwo.dynamicConfirmDir,
        triesPath: jobs.jobTwo.summaryPath,
        logsPath: jobs.jobTwo.readingsFile,
      },
    }),
  ].join("\n");
}

async function runJsonlAndStdioProbes(options: {
  readonly folder: string;
  readonly staticConfirmDir: string;
  readonly binDir: string;
  readonly jobOne: DynamicJobPaths;
  readonly jobTwo: DynamicJobPaths;
}): Promise<{
  readonly jsonlExit: number;
  readonly replies: readonly Record<string, unknown>[];
  readonly stdioExit: number;
  readonly stdioReply: unknown;
}> {
  const childEnv = makeEnvRecord([
    ["HOME", options.folder],
    ["PATH", `${options.binDir}:${Bun.env.PATH ?? "/usr/bin:/bin"}`],
  ]);
  const frames = buildJsonlFramesForJobs(options.binDir, {
    jobOne: options.jobOne,
    jobTwo: options.jobTwo,
  });
  const commonFlags = [
    "--sealed",
    options.staticConfirmDir,
    "--verdict-option",
    "continue",
    "--verdict-option",
    "broken",
    "--allow-host",
    "torad-server",
    "--allow-host",
    readHostname(),
  ];
  const jsonlProc = Bun.spawn([process.execPath, WORKER_SCRIPT, "--jsonl", ...commonFlags], {
    cwd: options.folder,
    env: childEnv,
    stdin: new TextEncoder().encode(`${frames}\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [jsonlExit, jsonlOut] = await Promise.all([jsonlProc.exited, new Response(jsonlProc.stdout).text()]);
  const replies: Record<string, unknown>[] = jsonlOut
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const stdioProc = Bun.spawn([process.execPath, WORKER_SCRIPT, "--stdin", ...commonFlags], {
    cwd: options.folder,
    env: childEnv,
    stdin: new TextEncoder().encode(
      JSON.stringify({
        cwd: options.jobOne.scoresDir,
        readOnlyFrom: [options.jobOne.scoresDir, options.binDir],
        sealedPaths: [options.jobOne.dynamicConfirmDir],
        triesPath: options.jobOne.summaryPath,
      }),
    ),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdioExit, stdioOut] = await Promise.all([stdioProc.exited, new Response(stdioProc.stdout).text()]);
  return { jsonlExit, replies, stdioExit, stdioReply: JSON.parse(stdioOut) };
}

export type { DynamicJobPaths };
export {
  BLANK_DYNAMIC_INPUT,
  createDynamicJobWorkspace,
  makeDynamicBaseWorkerConfig,
  runJobProbeTurn,
  runJsonlAndStdioProbes,
  writeDynamicProbeScript,
  writeFakeClaudeSpliceLauncher,
};
