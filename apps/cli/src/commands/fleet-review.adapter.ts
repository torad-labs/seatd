import { withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import type { Environment } from "../cli/cli-environment.types.ts";
import { isCommitArtifact } from "../cli/fleet-command.policy.ts";

const SYSTEM_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const CLEAN_FILTER = /^filter\..*\.(?:clean|process)$/isu;
const INCOMPLETE_INDEX = /^(?:[a-zS] |H 160000 )/u;
const BRANCH_OID = "# branch.oid ";

// Bind both Git paths to the supplied root (including linked worktrees). Never discover
// a parent repository, inherit GIT_DIR, refresh the index on disk or fetch missing objects.
function startGit(repo: string, words: readonly string[]): Bun.Subprocess<"ignore", "pipe", "ignore"> {
  const executable = Bun.which("git", Object.fromEntries([["PATH", SYSTEM_PATH]]));
  if (executable === null) {
    throw new Error("Git is not installed on the system path");
  }
  return Bun.spawn(
    [
      executable,
      "--no-pager",
      "--no-replace-objects",
      "--git-dir=.git",
      "--work-tree=.",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "status.submoduleSummary=false",
      ...words,
    ],
    {
      cwd: repo,
      env: Object.fromEntries([
        ["PATH", SYSTEM_PATH],
        ["LC_ALL", "C"],
        ["GIT_CONFIG_NOSYSTEM", "1"],
        ["GIT_CONFIG_GLOBAL", "/dev/null"],
        ["GIT_OPTIONAL_LOCKS", "0"],
        ["GIT_NO_LAZY_FETCH", "1"],
        ["GIT_ALLOW_PROTOCOL", ""],
        ["GIT_ATTR_NOSYSTEM", "1"],
        ["GIT_TERMINAL_PROMPT", "0"],
      ]),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
}

async function git(repo: string, words: readonly string[]): Promise<string> {
  const child = startGit(repo, words);
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) {
    throw new Error(`git ${words[0]} failed; check the repository root and local objects`);
  }
  return output;
}

// Disambiguate object IDs, never revision expressions, ref names or tag targets.
async function commitOf(repo: string, artifact: string): Promise<string> {
  if (!isCommitArtifact(artifact)) {
    throw new Error("the reported artifact must be a hexadecimal Git commit ID");
  }
  const prefix = artifact.toLowerCase();
  const commit = (await git(repo, ["rev-parse", `--disambiguate=${prefix}`])).trim();
  if (
    !(OBJECT_ID.test(commit) && commit.startsWith(prefix)) ||
    (await git(repo, ["cat-file", "-t", commit])).trim() !== "commit"
  ) {
    throw new Error("the reported artifact does not identify one local Git commit");
  }
  return commit;
}

async function digestOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk: Uint8Array): void {
        hash.update(chunk);
      },
    }),
  );
  return hash.digest("hex");
}

interface Worktree {
  readonly head: string;
  readonly isClean: boolean;
}

// Status can run a configured clean filter or descend into a separately configured
// submodule. Neither is a read-only inspection. Hidden index entries also cannot
// establish that the files the check will see are the committed ones.
async function reviewWorktree(repo: string): Promise<Worktree> {
  const keys = await git(repo, ["config", "--name-only", "--null", "--list"]);
  if (keys.split("\0").some((key) => CLEAN_FILTER.test(key))) {
    throw new Error("cannot inspect status with repository clean filters");
  }
  const entries = await git(repo, ["ls-files", "--stage", "-v", "-z"]);
  if (entries.split("\0").some((entry) => INCOMPLETE_INDEX.test(entry))) {
    throw new Error("cannot establish clean status with submodules or hidden index entries");
  }
  const status = await git(repo, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-ahead-behind",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  const rows = status.split("\0");
  const head = rows.find((row) => row.startsWith(BRANCH_OID))?.slice(BRANCH_OID.length);
  if (head === undefined || !OBJECT_ID.test(head)) {
    throw new Error("the repository has no readable HEAD commit");
  }
  return { head, isClean: rows.every((row) => row === "" || row.startsWith("# ")) };
}

async function inspectReport(
  repo: string,
  artifact: string,
): Promise<
  Worktree & {
    readonly commit: string;
    readonly files: readonly string[];
  }
> {
  const commit = await commitOf(repo, artifact);
  const paths = await git(repo, [
    "diff-tree",
    "--root",
    "-r",
    "-m",
    "--name-only",
    "--no-commit-id",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "-z",
    commit,
    "--",
  ]);
  const files = [...new Set(paths.split("\0").filter((path) => path !== ""))];
  return { commit, files, ...(await reviewWorktree(repo)) };
}

interface CheckPlan {
  readonly identity: string;
  run(): Promise<{ readonly exitCode: number; readonly digest: string }>;
}

async function prepareReviewCheck(input: {
  readonly repo: string;
  readonly program: string;
  readonly env: Environment;
  resolve(path: string): string;
}): Promise<CheckPlan> {
  const { repo, program } = input;
  const env = Object.fromEntries(
    Object.entries(withoutSeatdOwn(input.env)).filter(([key]) => !key.startsWith("GIT_")),
  );
  // A bare name selects the manager's tool, never an implicit lookup in the worker's cwd.
  const search = (env.PATH ?? SYSTEM_PATH)
    .split(":")
    .filter((directoryName) => directoryName.startsWith("/"))
    .join(":");
  env.PATH = search;
  env.PWD = repo;
  let path: string | null = program;
  if (!program.includes("/")) {
    path = Bun.which(program, Object.fromEntries([["PATH", search]]));
  }
  if (path === null) {
    throw new Error("the --check program was not found");
  }
  // Resolve the directory physically, but retain the invoked name: multicall
  // executables can perform different checks through different links.
  const split = path.lastIndexOf("/") + 1;
  const directory = input.resolve(path.slice(0, split));
  const executable = `${directory}/${path.slice(split)}`;
  const target = input.resolve(executable);
  const file = Bun.file(target);
  if (!(await file.stat()).isFile()) {
    throw new Error("the --check program must be a regular file");
  }
  const contents = await digestOf(file.stream());
  const identity = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([executable, target, contents]))
    .digest("hex");
  return { identity, run: () => runReviewCheck({ repo, env, executable, identity }) };
}

async function runReviewCheck(input: {
  readonly repo: string;
  readonly env: Environment;
  readonly executable: string;
  readonly identity: string;
}): ReturnType<CheckPlan["run"]> {
  const { repo, env, executable, identity } = input;
  const child = Bun.spawn([executable], { cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  // Keep output out of both the ledger and the CLI's JSON stream. Drain and hash
  // each channel separately so scheduling does not change the evidence reference.
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    digestOf(child.stdout),
    digestOf(child.stderr),
  ]);
  const digest = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([identity, exitCode, stdout, stderr]))
    .digest("hex");
  return { exitCode, digest };
}

export { inspectReport, OBJECT_ID, prepareReviewCheck, reviewWorktree, startGit };
