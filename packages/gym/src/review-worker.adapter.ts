#!/usr/bin/env bun
import type { ReviewAuditInput } from "./review.types.ts";
import {
  checkInputsOutsideSealed,
  parseJsonlFrame,
  parseReviewCliArgs,
  type ReviewWorkerConfig,
  validateConfigPaths,
} from "./review-cli.policy.ts";
import {
  buildSanitizedChildEnv,
  classifyPath,
  detectSandboxBackend,
  findExistingClaudeScratchDirs,
  findExistingTmpReadablePaths,
  readHostname,
  resolveSpliceClaudeLauncher,
} from "./review-env.adapter.ts";
import { validateReviewFinding } from "./review-finding.policy.ts";
import { detectRentalHost } from "./review-host.policy.ts";
import { buildReviewAuditPrompt } from "./review-prompt.policy.ts";
import {
  buildClaudeReviewArgv,
  buildConfinedReviewCommand,
  type ResolvedSealedPath,
} from "./review-sandbox.policy.ts";

const MAX_STDERR_TAIL = 500;

interface ReviewOutcomeEnvelope {
  readonly outcome: string;
  readonly fields: Readonly<Record<string, string | boolean>>;
}

function skippedEnvelope(skippedEvent: string, reason: string, detail: string): ReviewOutcomeEnvelope {
  return {
    outcome: skippedEvent,
    fields: { status: "skipped", reason, detail },
  };
}

function errorMessageOf(caughtError: unknown): string {
  if (caughtError instanceof Error) {
    return caughtError.message;
  }
  return String(caughtError);
}

function resolveInnerCommand(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | ReviewOutcomeEnvelope {
  if (config.customInnerArgv === undefined) {
    const launcherArgv = resolveSpliceClaudeLauncher(env);
    if (launcherArgv === undefined) {
      return skippedEnvelope(
        config.skippedEvent,
        "splice-claude-unavailable",
        "claude-splice (or splice + claude) was not found on PATH",
      );
    }
    const promptText = buildReviewAuditPrompt(input, {
      cwd: config.cwd,
      ...(config.skillPath !== undefined && { skillPath: config.skillPath }),
    });
    return buildClaudeReviewArgv({
      launcherArgv,
      promptText,
      ...(config.model !== undefined && { model: config.model }),
      ...(config.effort !== undefined && { effort: config.effort }),
      maxTurns: config.maxTurns,
    });
  }
  return config.customInnerArgv;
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
  readonly innerArgv: readonly string[];
}): Promise<ReviewOutcomeEnvelope> {
  const homeDir = options.env.HOME ?? "/tmp";
  const childEnv = buildSanitizedChildEnv(options.env, homeDir);
  let existingClaudeScratchDirs: readonly string[] = [];
  let readableTmpPaths: readonly string[] = [];
  if (options.sandbox.backend === "linux-bwrap") {
    [existingClaudeScratchDirs, readableTmpPaths] = await Promise.all([
      findExistingClaudeScratchDirs(homeDir),
      findExistingTmpReadablePaths(options.input),
    ]);
  }
  try {
    const launchCommand = buildConfinedReviewCommand({
      backend: options.sandbox.backend,
      sandboxExecutable: options.sandbox.executable,
      claudeArgv: options.innerArgv,
      cwd: options.cwdRealPath,
      homeDir,
      existingClaudeScratchDirs,
      readableTmpPaths,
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
  }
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
      "neither bwrap nor sandbox-exec is available to enforce read-only and sealed-path confinement",
    );
  }
  const cwdCheck = await classifyPath(config.cwd);
  if (cwdCheck.kind !== "directory") {
    return skippedEnvelope(
      config.skippedEvent,
      "missing-cwd",
      `working directory '${config.cwd}' is missing`,
    );
  }
  const sealedTargets = await Promise.all(config.sealedPaths.map((entry) => classifyPath(entry)));
  const sealedOverlap = checkInputsOutsideSealed(cwdCheck, input, sealedTargets);
  if (sealedOverlap !== undefined) {
    return skippedEnvelope(config.skippedEvent, "sealed-input-refused", sealedOverlap);
  }
  const innerArgv = resolveInnerCommand(config, input, env);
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
    innerArgv,
  });
}

async function runReviewWorkerCli(argv: readonly string[]): Promise<void> {
  const parsed = parseReviewCliArgs(argv);
  if (!parsed.isJsonl) {
    const result = await executeTrainingReview(parsed.config, parsed.singleInput);
    await Bun.stdout.write(`${JSON.stringify(result)}\n`);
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

if (Bun.main === import.meta.path) {
  await runReviewWorkerCli(Bun.argv.slice(2));
}

export type { ReviewWorkerConfig } from "./review-cli.policy.ts";
export type { ReviewOutcomeEnvelope };
export { executeTrainingReview, runReviewWorkerCli };
