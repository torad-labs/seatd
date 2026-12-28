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
  readonly homeDir: string;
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

function normalizePosixPath(rawPath: string): string {
  const parts = rawPath.split("/");
  const stack: string[] = [];
  for (const segment of parts) {
    if (segment === "..") {
      stack.pop();
    } else if (segment !== "" && segment !== ".") {
      stack.push(segment);
    }
  }
  return `/${stack.join("/")}`;
}

function isPathEqualOrWithin(candidatePath: string, boundaryPath: string): boolean {
  const candidate = normalizePosixPath(candidatePath);
  const boundary = normalizePosixPath(boundaryPath);
  if (boundary === "/") {
    return true;
  }
  return candidate === boundary || candidate.startsWith(`${boundary}/`);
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
  const seenDirs = new Set<string>();
  for (const rawDir of options.addDirs ?? []) {
    const trimmed = rawDir.trim();
    if (trimmed.startsWith("/")) {
      const normalized = normalizePosixPath(trimmed);
      if (!seenDirs.has(normalized)) {
        seenDirs.add(normalized);
        args.push("--add-dir", normalized);
      }
    }
  }
  if (options.model !== undefined && options.model.trim().length > 0) {
    args.push("--model", options.model.trim());
  }
  if (options.effort !== undefined && options.effort.trim().length > 0) {
    args.push("--effort", options.effort.trim());
  }
  return args;
}

function uniqueSealedMounts(targets: readonly ResolvedSealedPath[]): readonly {
  readonly mountPath: string;
  readonly kind: Exclude<SealedTargetKind, "missing">;
}[] {
  const seen = new Set<string>();
  const mounts: { readonly mountPath: string; readonly kind: Exclude<SealedTargetKind, "missing"> }[] = [];
  for (const target of targets) {
    if (target.kind !== "missing") {
      for (const candidate of [target.realPath, target.requestedPath]) {
        const normalized = normalizePosixPath(candidate);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          mounts.push({ mountPath: normalized, kind: target.kind });
        }
      }
    }
  }
  return mounts;
}

function appendReadableTmpMounts(args: string[], spec: ReviewSandboxSpec): void {
  const seen = new Set<string>();
  for (const rawPath of [spec.cwd, ...(spec.readableTmpPaths ?? [])]) {
    const normalized = normalizePosixPath(rawPath);
    if (normalized.startsWith("/tmp/") && !seen.has(normalized)) {
      seen.add(normalized);
      args.push("--ro-bind", normalized, normalized);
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
    args.push("--tmpfs", normalizePosixPath(scratchSubdir));
  }

  for (const mount of uniqueSealedMounts(spec.sealedTargets)) {
    if (mount.kind === "directory") {
      args.push("--tmpfs", mount.mountPath, "--remount-ro", mount.mountPath);
    } else {
      args.push("--ro-bind", "/dev/null", mount.mountPath);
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
  const normalized = normalizePosixPath(rawPath);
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
export {
  buildClaudeReviewArgv,
  buildConfinedReviewCommand,
  buildDarwinSeatbeltProfile,
  isPathEqualOrWithin,
  normalizePosixPath,
};
