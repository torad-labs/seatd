// Decides whether a pull request's full diff against its merge base is pure unconsumed prose (eligible to validate
// the diff and skip CI's 13-part native/test matrix) and whether it touches only paths that cannot affect the macOS
// release archives or the Desktop Stop product check. Ambiguous history, non-regular git modes, deletions or renames
// involving code, and any non-PR event fall back to the full checks.

import { PRODUCT_FILES } from "./product-check-verdict.ts";

const COMMIT_SHA = /^[0-9a-f]{40}$/iu;
/** Git tree modes for absent side of an add/delete (`000000`) and non-executable regular files (`100644`). */
const REGULAR_TEXT_MODES: ReadonlySet<string> = new Set(["000000", "100644"]);
/** Regular file modes including executable scripts (`100755`), excluding symlinks (`120000`) and submodules (`160000`). */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["000000", "100644", "100755"]);

/**
 * Prose files proven not read by any code, test, fixture, export rule, or archive packer.
 * Excluded on purpose:
 * - `README.md` and `SECURITY.md` (`scripts/version-places.ts`, `security-verb-lists.integration.test.ts`, `export-oss`);
 * - `THIRD_PARTY_NOTICES.md` (`scripts/pack-release.sh`);
 * - `docs/harness-profiles.md` (`doctor-profiles.policy.integration.test.ts`);
 * - `AGENTS.md` (symlink).
 */
const UNCONSUMED_PROSE_EXACT: ReadonlySet<string> = new Set([
  "CLAUDE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
]);

const NON_PACKAGED_EXACT: ReadonlySet<string> = new Set([
  ...UNCONSUMED_PROSE_EXACT,
  "AGENTS.md",
  "README.md",
  "SECURITY.md",
  "docs/harness-profiles.md",
  ".dependency-cruiser.mjs",
  ".gitleaks.toml",
  ".gitleaksignore",
  ".github/workflows/ci.yml",
  ".github/workflows/linux-x86_64.yml",
  "biome.jsonc",
  "knip.json",
  "sgconfig.yml",
  "scripts/bench-fleet.ts",
  "scripts/agent-checks.ts",
  "scripts/check-changed.ts",
  "scripts/check.ts",
  "scripts/ci-ownership-tests.ts",
  "scripts/ci-shards-check.ts",
  "scripts/ci-shards-matrix.ts",
  "scripts/ci-shards-wiring.ts",
  "scripts/ci-shards.ts",
  "scripts/container-check.sh",
  "scripts/model-sample.ts",
  "scripts/parity.ts",
  "scripts/pre-commit.sh",
  "scripts/pre-review-tests.ts",
  "scripts/remote-check.sh",
  "scripts/session-main.sh",
  "scripts/sweep-acp-model.ts",
  "scripts/test-command.ts",
  "scripts/test-file-times.ts",
  "scripts/test-full.ts",
  "scripts/test-timeout.ts",
  "scripts/test-timings-refresh.ts",
  "scripts/test-timings.json",
  "scripts/test-timings.ts",
]);

const NON_PACKAGED_PREFIXES: readonly string[] = [
  ".github/ISSUE_TEMPLATE/",
  "ast-grep/",
  "docs/",
  "fixtures/",
  "packaging/systemd/",
  "scripts/export-oss/",
  "scripts/lint-scope/",
  "scripts/pre-commit/",
  "scripts/systemd-acceptance/",
  "skill/",
  "wiki/",
];

const PRODUCT_FILE_SET: ReadonlySet<string> = new Set(PRODUCT_FILES);
const RAW_HEADER = /^:(?<oldMode>\d{6}) (?<newMode>\d{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]\d*$/iu;

interface ChangedEntry {
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
}

interface WorkflowScope {
  readonly ci: "full" | "prose";
  readonly packaged: "run" | "skip";
  readonly reason: string;
}

interface PullRequestCommits {
  readonly cwd: string;
  readonly baseSha: string;
  readonly headSha: string;
}

function isUnconsumedProse(path: string): boolean {
  if (UNCONSUMED_PROSE_EXACT.has(path)) {
    return true;
  }
  if (path === "docs/harness-profiles.md") {
    return false;
  }
  return (
    (path.startsWith("docs/") || path.startsWith("wiki/")) && path.endsWith(".md") && !path.includes("..")
  );
}

function isNonPackagedPath(path: string): boolean {
  if (
    PRODUCT_FILE_SET.has(path) ||
    path === "THIRD_PARTY_NOTICES.md" ||
    path.startsWith("fixtures/splice-harness-map/")
  ) {
    return false;
  }
  if (NON_PACKAGED_EXACT.has(path)) {
    return true;
  }
  if (NON_PACKAGED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return true;
  }
  return path.endsWith(".test.ts");
}

function isRegularTextEntry(entry: ChangedEntry): boolean {
  return REGULAR_TEXT_MODES.has(entry.oldMode) && REGULAR_TEXT_MODES.has(entry.newMode);
}

function isRegularFileEntry(entry: ChangedEntry): boolean {
  return REGULAR_FILE_MODES.has(entry.oldMode) && REGULAR_FILE_MODES.has(entry.newMode);
}

function classifyWorkflowEntries(entries: readonly ChangedEntry[]): WorkflowScope {
  if (entries.length === 0) {
    return { ci: "full", packaged: "run", reason: "no changed paths between merge base and head" };
  }
  const isProseOnly = entries.every((entry) => isRegularTextEntry(entry) && isUnconsumedProse(entry.path));
  if (isProseOnly) {
    return {
      ci: "prose",
      packaged: "skip",
      reason: `${entries.length} unconsumed prose file(s) changed`,
    };
  }
  const isNonPackagedOnly = entries.every(
    (entry) => isRegularFileEntry(entry) && isNonPackagedPath(entry.path),
  );
  if (isNonPackagedOnly) {
    return {
      ci: "full",
      packaged: "skip",
      reason: `${entries.length} non-packaged file(s) changed`,
    };
  }
  const firstPackaged = entries.find(
    (entry) => !(isRegularFileEntry(entry) && isNonPackagedPath(entry.path)),
  );
  return {
    ci: "full",
    packaged: "run",
    reason: `packaged or runtime input changed (${firstPackaged?.path ?? "unknown"})`,
  };
}

/** Parses `git diff --raw -z --no-renames` output; returns undefined if any record is malformed. */
function parseRawDiffZ(raw: string): readonly ChangedEntry[] | undefined {
  if (raw === "") {
    return [];
  }
  const parts = raw.split("\0");
  // Trailing NUL leaves one empty string at the end.
  if (parts.at(-1) !== "") {
    return undefined;
  }
  const fields = parts.slice(0, -1);
  if (fields.length % 2 !== 0) {
    return undefined;
  }
  const entries: ChangedEntry[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const header = fields[index] ?? "";
    const path = fields[index + 1] ?? "";
    const matched = RAW_HEADER.exec(header)?.groups;
    const oldMode = matched?.oldMode;
    const newMode = matched?.newMode;
    if (oldMode === undefined || newMode === undefined || path === "") {
      return undefined;
    }
    entries.push({ path, oldMode, newMode });
  }
  return entries;
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly exit: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn(["git", "--literal-pathspecs", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, stdout, stderr };
}

/**
 * Classifies a pull request against its actual merge base and runs `git diff --check` when prose-only.
 * Returns `{ fault }` only when a prose-only diff fails whitespace/conflict-marker validation; any missing or
 * ambiguous Git history falls back conservatively to `{ ci: "full", packaged: "run" }`.
 */
async function evaluatePullRequestScope(
  commits: PullRequestCommits,
): Promise<WorkflowScope | { readonly fault: string }> {
  const { cwd, baseSha, headSha } = commits;
  if (!(COMMIT_SHA.test(baseSha) && COMMIT_SHA.test(headSha))) {
    return { ci: "full", packaged: "run", reason: "pull request base or head SHA is absent" };
  }
  const baseResult = await runGit(cwd, ["merge-base", "--all", baseSha, headSha]);
  const bases = baseResult.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const [mergeBase = ""] = bases;
  if (baseResult.exit !== 0 || bases.length !== 1 || !COMMIT_SHA.test(mergeBase)) {
    return { ci: "full", packaged: "run", reason: "unique merge base could not be resolved" };
  }
  const diffResult = await runGit(cwd, ["diff", "--raw", "-z", "--no-renames", mergeBase, headSha, "--"]);
  if (diffResult.exit !== 0) {
    return { ci: "full", packaged: "run", reason: "git diff against merge base failed" };
  }
  const entries = parseRawDiffZ(diffResult.stdout);
  if (entries === undefined) {
    return { ci: "full", packaged: "run", reason: "git diff output could not be parsed" };
  }
  const scope = classifyWorkflowEntries(entries);
  if (scope.ci === "prose") {
    const check = await runGit(cwd, ["diff", "--check", mergeBase, headSha, "--"]);
    if (check.exit !== 0) {
      const detail = `${check.stdout}\n${check.stderr}`.trim();
      return { fault: detail || "prose diff failed git diff --check" };
    }
  }
  return scope;
}

export type { ChangedEntry, PullRequestCommits, WorkflowScope };
export {
  classifyWorkflowEntries,
  evaluatePullRequestScope,
  isNonPackagedPath,
  isUnconsumedProse,
  parseRawDiffZ,
};
