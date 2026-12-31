import { isPathWithin, normalizeAbsolutePath } from "@seatd/host/confinement.port";
import type { ReviewAuditInput } from "./review.types.ts";
import type { ReviewWorkerConfig } from "./review-cli.policy.ts";
import { validateReviewFinding } from "./review-finding.policy.ts";
import { buildReviewAuditPrompt } from "./review-prompt.policy.ts";
import {
  absoluteInputPaths,
  buildClaudeReviewArgv,
  type ResolvedSealedPath,
} from "./review-sandbox.policy.ts";

const MAX_STDERR_TAIL = 500;

interface SpawnedReviewRun {
  readonly hasTimedOut: boolean;
  readonly exitCode: number;
  readonly stdoutText: string;
  readonly stderrText: string;
}

function errorMessageOf(caughtError: unknown): string {
  if (caughtError instanceof Error) {
    return caughtError.message;
  }
  return String(caughtError);
}

function parentDirectoryOf(filePath: string): string {
  const normalized = normalizeAbsolutePath(filePath);
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex <= 0) {
    return "/";
  }
  return normalized.slice(0, slashIndex);
}

interface ReviewOutcomeEnvelope {
  readonly outcome: string;
  readonly fields: Readonly<Record<string, string | boolean>>;
}

function skippedEnvelope(skippedEvent: string, reason: string, detail: string): ReviewOutcomeEnvelope {
  return { outcome: skippedEvent, fields: { status: "skipped", reason, detail } };
}

function settleProcessOutput(
  config: ReviewWorkerConfig,
  run: SpawnedReviewRun,
  options: { readonly sealedTargets: readonly ResolvedSealedPath[] },
): ReviewOutcomeEnvelope {
  if (run.hasTimedOut) {
    return skippedEnvelope(
      config.skippedEvent,
      "claude-timeout",
      `review timed out after ${config.timeoutMs}ms`,
    );
  }
  const validation = validateReviewFinding(run.stdoutText, {
    sealedPaths: options.sealedTargets.flatMap((entry) => [entry.requestedPath, entry.realPath]),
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

function checkAllowedRoots(
  cwdTarget: ResolvedSealedPath,
  input: ReviewAuditInput,
  allowedRoots: readonly ResolvedSealedPath[],
): string | undefined {
  if (allowedRoots.length === 0) {
    return undefined;
  }
  const matchesAllowed = (candidate: string): boolean =>
    allowedRoots.some(
      (root) => isPathWithin(candidate, root.realPath) || isPathWithin(candidate, root.requestedPath),
    );
  if (!(matchesAllowed(cwdTarget.realPath) || matchesAllowed(cwdTarget.requestedPath))) {
    return `cwd '${cwdTarget.requestedPath}' lies outside readOnlyFrom roots`;
  }
  const disallowed = absoluteInputPaths(input).find((candidate) => !matchesAllowed(candidate));
  if (disallowed !== undefined) {
    return `input path '${disallowed}' lies outside readOnlyFrom roots`;
  }
  return undefined;
}

function resolveAddDirs(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
  options: { readonly homeDir: string; readonly allowedRoots: readonly ResolvedSealedPath[] },
): readonly string[] {
  const dirs: string[] = [];
  let skillDir = `${options.homeDir}/.agents/skills/training-audit`;
  if (config.skillPath?.startsWith("/") === true) {
    skillDir = parentDirectoryOf(config.skillPath);
  }
  if (skillDir.startsWith("/")) {
    dirs.push(skillDir);
  }
  if (options.allowedRoots.length > 0) {
    for (const root of options.allowedRoots) {
      if (root.kind === "file") {
        dirs.push(parentDirectoryOf(root.realPath));
      } else {
        dirs.push(root.realPath);
      }
    }
    return dirs;
  }
  return [...dirs, ...absoluteInputPaths(input).map(parentDirectoryOf)];
}

function buildReviewInnerArgv(
  config: ReviewWorkerConfig,
  input: ReviewAuditInput,
  options: {
    readonly homeDir: string;
    readonly launcherArgv: readonly string[] | undefined;
    readonly allowedRoots: readonly ResolvedSealedPath[];
  },
): readonly string[] | ReviewOutcomeEnvelope {
  if (config.customInnerArgv !== undefined) {
    return config.customInnerArgv;
  }
  if (options.launcherArgv === undefined) {
    return skippedEnvelope(
      config.skippedEvent,
      "splice-claude-unavailable",
      "claude-splice (or splice + claude) was not found on PATH",
    );
  }
  const promptText = buildReviewAuditPrompt(input, {
    cwd: config.cwd,
    ...(config.skillPath !== undefined && { skillPath: config.skillPath }),
    ...(config.extraInstructions !== undefined && { extraInstructions: config.extraInstructions }),
    ...(config.verdictOptions !== undefined && { verdictOptions: config.verdictOptions }),
  });
  return buildClaudeReviewArgv({
    launcherArgv: options.launcherArgv,
    promptText,
    addDirs: resolveAddDirs(config, input, {
      homeDir: options.homeDir,
      allowedRoots: options.allowedRoots,
    }),
    ...(config.verdictOptions !== undefined && { verdictOptions: config.verdictOptions }),
    ...(config.model !== undefined && { model: config.model }),
    ...(config.effort !== undefined && { effort: config.effort }),
    maxTurns: config.maxTurns,
  });
}

function normalizeDynamicPathList(rawList: string | readonly string[] | undefined): readonly string[] {
  if (rawList === undefined || rawList === "") {
    return [];
  }
  if (typeof rawList === "string") {
    return [rawList];
  }
  return rawList;
}

function resolveInvocationConfig(
  baseConfig: ReviewWorkerConfig,
  input: ReviewAuditInput,
): ReviewWorkerConfig {
  let effectiveCwd = baseConfig.cwd;
  if (input.cwd !== undefined && input.cwd !== "") {
    effectiveCwd = input.cwd;
  }
  const effectiveSealed = [
    ...new Set([...baseConfig.sealedPaths, ...normalizeDynamicPathList(input.sealedPaths)]),
  ];
  let effectiveReadOnly: readonly string[] | undefined;
  if (baseConfig.readOnlyFrom !== undefined || input.readOnlyFrom !== undefined) {
    effectiveReadOnly = [
      ...new Set([...(baseConfig.readOnlyFrom ?? []), ...normalizeDynamicPathList(input.readOnlyFrom)]),
    ];
  }
  return {
    ...baseConfig,
    cwd: effectiveCwd,
    sealedPaths: effectiveSealed,
    ...(effectiveReadOnly !== undefined && { readOnlyFrom: effectiveReadOnly }),
  };
}

function checkInputsOutsideSealed(
  cwdTarget: ResolvedSealedPath,
  input: ReviewAuditInput,
  sealedTargets: readonly ResolvedSealedPath[],
): string | undefined {
  for (const sealed of sealedTargets) {
    if (
      isPathWithin(cwdTarget.realPath, sealed.realPath) ||
      isPathWithin(cwdTarget.requestedPath, sealed.requestedPath)
    ) {
      return `cwd '${cwdTarget.requestedPath}' cannot lie inside sealed path '${sealed.requestedPath}'`;
    }
  }
  for (const candidate of absoluteInputPaths(input)) {
    for (const sealed of sealedTargets) {
      if (isPathWithin(candidate, sealed.requestedPath) || isPathWithin(candidate, sealed.realPath)) {
        return `input path '${candidate}' lies inside sealed path '${sealed.requestedPath}'`;
      }
    }
  }
  return undefined;
}

function validateConfigPaths(config: ReviewWorkerConfig): string | undefined {
  const allowedRoots = config.readOnlyFrom ?? [];
  if (
    config.cwd.trim().length === 0 ||
    !config.cwd.startsWith("/") ||
    config.cwd.includes("\0") ||
    (config.sealedPaths.length === 0 && allowedRoots.length === 0)
  ) {
    return "cwd must be absolute and at least one sealedPaths or readOnlyFrom entry is required";
  }
  const invalidPath = [...config.sealedPaths, ...allowedRoots].find(
    (entry) => entry.trim().length === 0 || !entry.startsWith("/") || entry.includes("\0"),
  );
  if (invalidPath !== undefined) {
    return `invalid path '${invalidPath}'`;
  }
  return undefined;
}

export type { ReviewOutcomeEnvelope, SpawnedReviewRun };
export {
  buildReviewInnerArgv,
  checkAllowedRoots,
  checkInputsOutsideSealed,
  errorMessageOf,
  resolveInvocationConfig,
  settleProcessOutput,
  skippedEnvelope,
  validateConfigPaths,
};
