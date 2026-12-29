import type { ReviewAuditInput } from "./review.types.ts";
import {
  checkInputsOutsideSealed,
  parseJsonlFrame,
  parseReviewCliArgs,
  type ReviewWorkerConfig,
  validateConfigPaths,
} from "./review-cli.policy.ts";
import {
  buildReviewInnerArgv,
  checkAllowedRoots,
  type ReviewOutcomeEnvelope,
  skippedEnvelope,
} from "./review-command.policy.ts";
import {
  buildSanitizedChildEnv,
  classifyPath,
  createReviewScratchTmpDir,
  detectSandboxBackend,
  findExistingClaudeScratchDirs,
  findExistingTmpReadablePaths,
  readHostname,
  removeReviewScratchTmpDir,
  resolveSpliceClaudeLauncher,
} from "./review-env.adapter.ts";
import { validateReviewFinding } from "./review-finding.policy.ts";
import { detectRentalHost } from "./review-host.policy.ts";
import { buildConfinedReviewCommand, type ResolvedSealedPath } from "./review-sandbox.policy.ts";

const MAX_STDERR_TAIL = 500;
const COMPILED_FS_PREFIX = "/$bunfs/";

function errorMessageOf(caughtError: unknown): string {
  if (caughtError instanceof Error) {
    return caughtError.message;
  }
  return String(caughtError);
}

interface SpawnedReviewRun {
  readonly hasTimedOut: boolean;
  readonly exitCode: number;
  readonly stdoutText: string;
  readonly stderrText: string;
}

async function runConfinedProcess(
  launchCommand: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number },
): Promise<SpawnedReviewRun> {
  const child = Bun.spawn([...launchCommand], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGKILL",
  });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, options.timeoutMs);
  try {
    const [exitCode, stdoutText, stderrText] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { hasTimedOut, exitCode, stdoutText, stderrText };
  } finally {
    clearTimeout(timer);
  }
}

function settleProcessOutput(
  config: ReviewWorkerConfig,
  run: SpawnedReviewRun,
  sealedTargets: readonly ResolvedSealedPath[],
): ReviewOutcomeEnvelope {
  if (run.hasTimedOut) {
    return skippedEnvelope(
      config.skippedEvent,
      "claude-timeout",
      `review timed out after ${config.timeoutMs}ms`,
    );
  }
  const validation = validateReviewFinding(run.stdoutText, {
    sealedPaths: sealedTargets.flatMap((entry) => [entry.requestedPath, entry.realPath]),
    ...(config.verdictOptions !== undefined && { verdictOptions: config.verdictOptions }),
  });
  if (validation.isOk) {
    return {
      outcome: config.completedEvent,
      fields: {
        status: "completed",
        evidence: validation.finding.evidence,
        cause: validation.finding.cause,
        strongestOtherCause: validation.finding.strongestOtherCause,
        proposedChange: validation.finding.proposedChange,
        predictedResult: validation.finding.predictedResult,
        verdict: validation.finding.verdict,
        isNoChange: validation.finding.isNoChange,
      },
    };
  }
  if (run.exitCode !== 0) {
    const tail = (run.stderrText.trim() || run.stdoutText.trim()).slice(0, MAX_STDERR_TAIL);
    let suffix = "";
    if (tail.length > 0) {
      suffix = `: ${tail}`;
    }
    return skippedEnvelope(config.skippedEvent, "claude-error", `reviewer exited ${run.exitCode}${suffix}`);
  }
  return skippedEnvelope(config.skippedEvent, validation.reason, validation.detail);
}

async function runSandboxedReview(options: {
  readonly config: ReviewWorkerConfig;
  readonly input: ReviewAuditInput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sandbox: NonNullable<ReturnType<typeof detectSandboxBackend>>;
  readonly cwdRealPath: string;
  readonly sealedTargets: readonly ResolvedSealedPath[];
  readonly allowedRoots: readonly ResolvedSealedPath[];
  readonly innerArgv: readonly string[];
}): Promise<ReviewOutcomeEnvelope> {
  const homeDir = options.env.HOME ?? "/tmp";
  let scratchTmpDir: string | undefined;
  let existingClaudeScratchDirs: readonly string[] = [];
  let readableTmpPaths: readonly string[] = [];
  if (options.sandbox.backend === "linux-bwrap") {
    [existingClaudeScratchDirs, readableTmpPaths] = await Promise.all([
      findExistingClaudeScratchDirs(homeDir),
      findExistingTmpReadablePaths(options.input, options.allowedRoots),
    ]);
  } else {
    scratchTmpDir = createReviewScratchTmpDir();
  }
  const childEnv = buildSanitizedChildEnv(options.env, homeDir, scratchTmpDir ?? "/tmp");
  try {
    const launchCommand = buildConfinedReviewCommand({
      backend: options.sandbox.backend,
      sandboxExecutable: options.sandbox.executable,
      claudeArgv: options.innerArgv,
      cwd: options.cwdRealPath,
      homeDir,
      existingClaudeScratchDirs,
      readableTmpPaths,
      ...(scratchTmpDir !== undefined && { scratchTmpDir }),
      sealedTargets: options.sealedTargets,
      env: childEnv,
    });
    const run = await runConfinedProcess(launchCommand, {
      cwd: options.cwdRealPath,
      env: childEnv,
      timeoutMs: options.config.timeoutMs,
    });
    return settleProcessOutput(options.config, run, options.sealedTargets);
  } catch (execError) {
    return skippedEnvelope(options.config.skippedEvent, "claude-error", errorMessageOf(execError));
  } finally {
    if (scratchTmpDir !== undefined) {
      removeReviewScratchTmpDir(scratchTmpDir);
    }
  }
}

function refusePaths(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
  resolved: {
    readonly cwd: ResolvedSealedPath;
    readonly sealedTargets: readonly ResolvedSealedPath[];
    readonly allowedRoots: readonly ResolvedSealedPath[];
  },
): ReviewOutcomeEnvelope | undefined {
  if (resolved.cwd.kind !== "directory") {
    return skippedEnvelope(
      config.skippedEvent,
      "missing-cwd",
      `working directory '${config.cwd}' is missing`,
    );
  }
  const rootViolation = checkAllowedRoots(resolved.cwd, input, resolved.allowedRoots);
  if (rootViolation !== undefined) {
    return skippedEnvelope(config.skippedEvent, "outside-read-only-roots", rootViolation);
  }
  const sealedOverlap = checkInputsOutsideSealed(resolved.cwd, input, resolved.sealedTargets);
  if (sealedOverlap !== undefined) {
    return skippedEnvelope(config.skippedEvent, "sealed-input-refused", sealedOverlap);
  }
  return undefined;
}

async function executeTrainingReview(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
): Promise<ReviewOutcomeEnvelope> {
  const env = config.env ?? Bun.env;
  const rentalVerdict = detectRentalHost(env, {
    hostname: readHostname(config.hostname),
    ...(config.allowedHosts.length > 0 && { allowedHosts: config.allowedHosts }),
  });
  if (!rentalVerdict.isAllowed) {
    return skippedEnvelope(config.skippedEvent, rentalVerdict.reason, rentalVerdict.detail);
  }
  const badConfig = validateConfigPaths(config);
  if (badConfig !== undefined) {
    return skippedEnvelope(config.skippedEvent, "invalid-config", badConfig);
  }
  const sandbox = detectSandboxBackend();
  if (sandbox === undefined) {
    return skippedEnvelope(
      config.skippedEvent,
      "confinement-unavailable",
      "neither bwrap nor sandbox-exec is available to enforce read-only confinement",
    );
  }
  const [cwdCheck, sealedTargets, allowedRoots] = await Promise.all([
    classifyPath(config.cwd),
    Promise.all(config.sealedPaths.map((entry) => classifyPath(entry))),
    Promise.all((config.readOnlyFrom ?? []).map((entry) => classifyPath(entry))),
  ]);
  const refusal = refusePaths(config, input, { cwd: cwdCheck, sealedTargets, allowedRoots });
  if (refusal !== undefined) {
    return refusal;
  }
  let launcherArgv: readonly string[] | undefined;
  if (config.customInnerArgv === undefined) {
    launcherArgv = resolveSpliceClaudeLauncher(env);
  }
  const innerArgv = buildReviewInnerArgv(config, input, {
    homeDir: env.HOME ?? "/tmp",
    launcherArgv,
    allowedRoots,
  });
  if ("outcome" in innerArgv) {
    return innerArgv;
  }
  return await runSandboxedReview({
    config,
    input,
    env,
    sandbox,
    cwdRealPath: cwdCheck.realPath,
    sealedTargets,
    allowedRoots,
    innerArgv,
  });
}

async function runReviewWorkerCli(argv: readonly string[]): Promise<void> {
  const parsed = parseReviewCliArgs(argv);
  if (!parsed.isJsonl) {
    const single = await executeTrainingReview(parsed.config, parsed.singleInput);
    await Bun.stdout.write(`${JSON.stringify(single)}\n`);
    return;
  }
  for await (const rawLine of console) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      try {
        const frame = parseJsonlFrame(trimmed);
        const envelope = await executeTrainingReview(parsed.config, frame.input);
        await Bun.stdout.write(`${JSON.stringify({ id: frame.requestId, ...envelope })}\n`);
      } catch (frameError) {
        const skipped = skippedEnvelope(
          parsed.config.skippedEvent,
          "invalid-request",
          errorMessageOf(frameError),
        );
        await Bun.stdout.write(`${JSON.stringify({ id: "", ...skipped })}\n`);
      }
    }
  }
}

if (!import.meta.path.startsWith(COMPILED_FS_PREFIX) && Bun.main === import.meta.path) {
  await runReviewWorkerCli(Bun.argv.slice(2));
}

export type { ReviewWorkerConfig } from "./review-cli.policy.ts";
export type { ReviewOutcomeEnvelope } from "./review-command.policy.ts";
export { executeTrainingReview, runReviewWorkerCli };
