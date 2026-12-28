import type { ReviewAuditInput } from "./review.types.ts";
import type { ReviewWorkerConfig } from "./review-cli.policy.ts";
import { buildReviewAuditPrompt } from "./review-prompt.policy.ts";
import {
  buildClaudeReviewArgv,
  isPathEqualOrWithin,
  normalizePosixPath,
  type ResolvedSealedPath,
} from "./review-sandbox.policy.ts";

function parentDirectoryOf(filePath: string): string {
  const normalized = normalizePosixPath(filePath);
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
      (root) =>
        isPathEqualOrWithin(candidate, root.realPath) || isPathEqualOrWithin(candidate, root.requestedPath),
    );
  if (!(matchesAllowed(cwdTarget.realPath) || matchesAllowed(cwdTarget.requestedPath))) {
    return `cwd '${cwdTarget.requestedPath}' lies outside readOnlyFrom roots`;
  }
  const inputPaths = [input.triesPath, input.logsPath, input.dataPath, input.historyPath]
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("/"));
  const disallowed = inputPaths.find((candidate) => !matchesAllowed(candidate));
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
  for (const rawInput of [input.triesPath, input.logsPath, input.dataPath, input.historyPath]) {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("/")) {
      dirs.push(parentDirectoryOf(trimmed));
    }
  }
  return dirs;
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

export type { ReviewOutcomeEnvelope };
export { buildReviewInnerArgv, checkAllowedRoots, resolveAddDirs, skippedEnvelope };
