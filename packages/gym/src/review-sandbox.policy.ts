import { normalizeAbsolutePath } from "@seatd/host/confinement.port";
import {
  buildDarwinFilesystemSeatbeltProfile,
  buildFilesystemSandboxCommand,
  type ResolvedSealedPath,
} from "@seatd/host/filesystem-sandbox.policy";
import type { ReviewAuditInput } from "./review.types.ts";
import { buildReviewFindingJsonSchema } from "./review-finding.policy.ts";

interface ReviewSandboxSpec {
  readonly backend: "linux-bwrap" | "darwin-sandbox-exec";
  readonly sandboxExecutable: string;
  readonly claudeArgv: readonly string[];
  readonly cwd: string;
  readonly existingClaudeScratchDirs: readonly string[];
  readonly readableTmpPaths?: readonly string[] | undefined;
  readonly scratchTmpDir?: string | undefined;
  readonly sealedTargets: readonly ResolvedSealedPath[];
  readonly env: Readonly<Record<string, string>>;
}

interface BuildClaudeReviewArgsOptions {
  readonly launcherArgv: readonly string[];
  readonly promptText: string;
  readonly addDirs?: readonly string[] | undefined;
  readonly verdictOptions?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly maxTurns: number;
}

/** The files and folders a review input names, so every boundary check reads the same trimmed paths. */
function absoluteInputPaths(input: ReviewAuditInput): readonly string[] {
  return [input.triesPath, input.logsPath, input.dataPath, input.historyPath]
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("/"));
}

function buildClaudeReviewArgv(options: BuildClaudeReviewArgsOptions): readonly string[] {
  const args: string[] = [
    ...options.launcherArgv,
    "-p",
    options.promptText,
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(buildReviewFindingJsonSchema(options.verdictOptions)),
    "--no-session-persistence",
    "--tools",
    "Read,Grep,Glob",
    "--permission-prompts",
    "none",
    "--max-turns",
    String(options.maxTurns),
  ];
  const absoluteDirs = (options.addDirs ?? []).map((dir) => dir.trim()).filter((dir) => dir.startsWith("/"));
  for (const dir of new Set(absoluteDirs.map(normalizeAbsolutePath))) {
    args.push("--add-dir", dir);
  }
  if (options.model !== undefined && options.model.trim().length > 0) {
    args.push("--model", options.model.trim());
  }
  if (options.effort !== undefined && options.effort.trim().length > 0) {
    args.push("--effort", options.effort.trim());
  }
  return args;
}

function buildDarwinSeatbeltProfile(
  sealedTargets: readonly ResolvedSealedPath[],
  scratchTmpDir?: string,
): string {
  return buildDarwinFilesystemSeatbeltProfile({
    sealedTargets,
    ...(scratchTmpDir !== undefined && { scratchTmpDir }),
  });
}

function buildConfinedReviewCommand(spec: ReviewSandboxSpec): readonly string[] {
  return buildFilesystemSandboxCommand({
    backend: spec.backend,
    sandboxExecutable: spec.sandboxExecutable,
    innerArgv: spec.claudeArgv,
    cwd: spec.cwd,
    existingScratchDirs: spec.existingClaudeScratchDirs,
    readableTmpPaths: spec.readableTmpPaths,
    scratchTmpDir: spec.scratchTmpDir,
    sealedTargets: spec.sealedTargets,
    shouldClearEnv: true,
    env: spec.env,
    network: "inherit",
  });
}

export type { ResolvedSealedPath, SealedTargetKind } from "@seatd/host/filesystem-sandbox.policy";
export type { BuildClaudeReviewArgsOptions, ReviewSandboxSpec };
export { absoluteInputPaths, buildClaudeReviewArgv, buildConfinedReviewCommand, buildDarwinSeatbeltProfile };
