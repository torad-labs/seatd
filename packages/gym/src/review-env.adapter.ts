import type { ReviewAuditInput } from "./review.types.ts";
import type { ResolvedSealedPath, SealedTargetKind } from "./review-sandbox.policy.ts";

const TRAILING_SLASHES = /\/+$/u;
const CLAUDE_SCRATCH_SUBDIRS = [
  "projects",
  "debug",
  "todos",
  "statsig",
  "shell-snapshots",
  "session-env",
] as const;

const PASSTHROUGH_ENV_KEYS = [
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "SPLICE_STATE_DIR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
] as const;

function isDirectoryError(caughtError: unknown): boolean {
  if (typeof caughtError !== "object" || caughtError === null) {
    return false;
  }
  return "code" in caughtError && caughtError.code === "EISDIR";
}

async function classifyPath(targetPath: string): Promise<ResolvedSealedPath> {
  let realPath = targetPath;
  const resolved = Bun.spawnSync(["realpath", "--", targetPath], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (resolved.exitCode === 0) {
    const text = resolved.stdout.toString().trim();
    if (text.startsWith("/")) {
      realPath = text;
    }
  }
  try {
    const stat = await Bun.file(realPath).stat();
    let kind: SealedTargetKind = "file";
    if (stat.isDirectory()) {
      kind = "directory";
    }
    return { requestedPath: targetPath, realPath, kind };
  } catch (statError) {
    if (isDirectoryError(statError)) {
      return { requestedPath: targetPath, realPath, kind: "directory" };
    }
    return { requestedPath: targetPath, realPath, kind: "missing" };
  }
}

async function findExistingClaudeScratchDirs(homeDir: string): Promise<readonly string[]> {
  if (!homeDir.startsWith("/")) {
    return [];
  }
  const baseHome = homeDir.replace(TRAILING_SLASHES, "");
  const classified = await Promise.all(
    CLAUDE_SCRATCH_SUBDIRS.map((subdir) => classifyPath(`${baseHome}/.claude/${subdir}`)),
  );
  return classified.filter((entry) => entry.kind === "directory").map((entry) => entry.realPath);
}

async function findExistingTmpReadablePaths(
  input: ReviewAuditInput,
  allowedRoots: readonly ResolvedSealedPath[],
): Promise<readonly string[]> {
  const rawPaths = [input.triesPath, input.logsPath, input.dataPath, input.historyPath]
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("/tmp/"));
  const classified = await Promise.all(rawPaths.map((entry) => classifyPath(entry)));
  return [...allowedRoots, ...classified]
    .filter((entry) => entry.kind !== "missing")
    .map((entry) => entry.realPath);
}

function detectSandboxBackend():
  | { readonly backend: "linux-bwrap" | "darwin-sandbox-exec"; readonly executable: string }
  | undefined {
  const bwrap = Bun.which("bwrap");
  if (bwrap !== null) {
    return { backend: "linux-bwrap", executable: bwrap };
  }
  const sandboxExec = Bun.which("sandbox-exec") ?? Bun.which("/usr/bin/sandbox-exec");
  if (sandboxExec !== null) {
    return { backend: "darwin-sandbox-exec", executable: sandboxExec };
  }
  return undefined;
}

function resolveSpliceClaudeLauncher(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const searchPath = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const pathOptions = Object.fromEntries([["PATH", searchPath]]);
  const claudeSplice = Bun.which("claude-splice", pathOptions);
  if (claudeSplice !== null) {
    return [claudeSplice];
  }
  const spliceBin = Bun.which("splice", pathOptions);
  const claudeBin = Bun.which("claude", pathOptions);
  if (claudeBin !== null && spliceBin !== null) {
    const realClaude = Bun.spawnSync(["realpath", "--", claudeBin], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
      .stdout.toString()
      .trim();
    if (realClaude.includes("splice")) {
      return [claudeBin];
    }
    return [spliceBin, "launch", "claude", "--direct", "--"];
  }
  return undefined;
}

function readHostname(overrideHost?: string): string {
  if (overrideHost !== undefined && overrideHost.trim().length > 0) {
    return overrideHost.trim();
  }
  const probe = Bun.spawnSync(["hostname"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  if (probe.exitCode === 0) {
    return probe.stdout.toString().trim();
  }
  return "";
}

function createReviewScratchTmpDir(): string {
  const mk = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-review-scratch-XXXXXX"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (mk.exitCode !== 0) {
    throw new Error(`mktemp failed: ${mk.stderr.toString()}`);
  }
  return mk.stdout.toString().trim();
}

function removeReviewScratchTmpDir(dirPath: string): void {
  if (
    dirPath.startsWith("/tmp/seatd-review-scratch-") ||
    dirPath.startsWith("/private/tmp/seatd-review-scratch-")
  ) {
    Bun.spawnSync(["rm", "-rf", "--", dirPath], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  }
}

function buildSanitizedChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  scratchTmpDir = "/tmp",
): Record<string, string> {
  const childEnv: Record<string, string> = Object.fromEntries([
    ["HOME", homeDir],
    ["PATH", sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin"],
    ["TMPDIR", scratchTmpDir],
    ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"],
  ]);
  for (const key of PASSTHROUGH_ENV_KEYS) {
    const existing = sourceEnv[key];
    if (existing !== undefined && existing.length > 0) {
      childEnv[key] = existing;
    }
  }
  return childEnv;
}

export {
  buildSanitizedChildEnv,
  classifyPath,
  createReviewScratchTmpDir,
  detectSandboxBackend,
  findExistingClaudeScratchDirs,
  findExistingTmpReadablePaths,
  readHostname,
  removeReviewScratchTmpDir,
  resolveSpliceClaudeLauncher,
};
