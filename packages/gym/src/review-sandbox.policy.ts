import { normalizeAbsolutePath } from "@seatd/host/confinement.port";
import type { ReviewAuditInput } from "./review.types.ts";
import { buildReviewFindingJsonSchema } from "./review-finding.policy.ts";

type SealedTargetKind = "directory" | "file" | "missing";

interface ResolvedSealedPath {
  readonly requestedPath: string;
  readonly realPath: string;
  readonly kind: SealedTargetKind;
}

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

const UNSAFE_SBPL = /["\\\r\n\0]/u;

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

/** Masks go on real paths: bwrap can't mount on a symlink, and a link to a masked path meets the mask. */
function sealedMounts(
  targets: readonly ResolvedSealedPath[],
): ReadonlyMap<string, Exclude<SealedTargetKind, "missing">> {
  const mounts = new Map<string, Exclude<SealedTargetKind, "missing">>();
  for (const target of targets) {
    if (target.kind !== "missing") {
      mounts.set(normalizeAbsolutePath(target.realPath), target.kind);
    }
  }
  return mounts;
}

function appendReadableTmpMounts(args: string[], spec: ReviewSandboxSpec): void {
  for (const path of new Set([spec.cwd, ...(spec.readableTmpPaths ?? [])].map(normalizeAbsolutePath))) {
    if (path.startsWith("/tmp/")) {
      args.push("--ro-bind", path, path);
    }
  }
}

function buildLinuxBwrapLaunch(spec: ReviewSandboxSpec): readonly string[] {
  const args: string[] = [
    spec.sandboxExecutable,
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ];

  appendReadableTmpMounts(args, spec);

  for (const scratchSubdir of spec.existingClaudeScratchDirs) {
    args.push("--tmpfs", normalizeAbsolutePath(scratchSubdir));
  }

  for (const [mountPath, kind] of sealedMounts(spec.sealedTargets)) {
    if (kind === "directory") {
      args.push("--tmpfs", mountPath, "--remount-ro", mountPath);
    } else {
      args.push("--ro-bind", "/dev/null", mountPath);
    }
  }

  args.push("--chdir", spec.cwd, "--clearenv");
  for (const [envKey, envVal] of Object.entries(spec.env)) {
    args.push("--setenv", envKey, envVal);
  }
  args.push("--", ...spec.claudeArgv);
  return args;
}

function sbplQuote(rawPath: string): string {
  if (UNSAFE_SBPL.test(rawPath)) {
    throw new Error(`Unsafe character in sandbox path: ${rawPath}`);
  }
  return `"${rawPath}"`;
}

function darwinVariants(rawPath: string): readonly string[] {
  const normalized = normalizeAbsolutePath(rawPath);
  const variants = new Set<string>([normalized]);
  if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
    variants.add(`/private${normalized}`);
  } else if (normalized.startsWith("/private/tmp/") || normalized === "/private/tmp") {
    variants.add(normalized.slice("/private".length));
  }
  if (normalized.startsWith("/var/") || normalized === "/var") {
    variants.add(`/private${normalized}`);
  } else if (normalized.startsWith("/private/var/") || normalized === "/private/var") {
    variants.add(normalized.slice("/private".length));
  }
  return [...variants];
}

function buildDarwinSeatbeltProfile(
  sealedTargets: readonly ResolvedSealedPath[],
  scratchTmpDir?: string,
): string {
  const deniedPaths = new Set<string>();
  for (const target of sealedTargets) {
    for (const candidate of [target.requestedPath, target.realPath]) {
      for (const variant of darwinVariants(candidate)) {
        deniedPaths.add(variant);
      }
    }
  }
  const writableLiterals = [
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/dtracehelper")',
  ];
  const trimmedScratch = scratchTmpDir?.trim() ?? "";
  if (trimmedScratch.startsWith("/")) {
    for (const variant of darwinVariants(trimmedScratch)) {
      writableLiterals.push(`(subpath ${sbplQuote(variant)})`);
    }
  }
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${writableLiterals.join(" ")})`,
  ];
  if (deniedPaths.size > 0) {
    const filters = [...deniedPaths].map((entry) => `(subpath ${sbplQuote(entry)})`).join(" ");
    lines.push(`(deny file-read* ${filters})`);
    lines.push(`(deny file-write* ${filters})`);
  }
  return lines.join("\n");
}

function buildConfinedReviewCommand(spec: ReviewSandboxSpec): readonly string[] {
  if (spec.backend === "linux-bwrap") {
    return buildLinuxBwrapLaunch(spec);
  }
  return [
    spec.sandboxExecutable,
    "-p",
    buildDarwinSeatbeltProfile(spec.sealedTargets, spec.scratchTmpDir),
    ...spec.claudeArgv,
  ];
}

export type { BuildClaudeReviewArgsOptions, ResolvedSealedPath, ReviewSandboxSpec, SealedTargetKind };
export { absoluteInputPaths, buildClaudeReviewArgv, buildConfinedReviewCommand, buildDarwinSeatbeltProfile };
