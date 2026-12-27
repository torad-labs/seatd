const TREE = /^[a-f0-9]{40,64}$/u;
const FILENAME = "routes.json";

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: Object.fromEntries([
      ["HOME", cwd],
      ["PATH", Bun.env.PATH],
      ["GIT_CONFIG_NOSYSTEM", "1"],
      ["GIT_CONFIG_GLOBAL", "/dev/null"],
    ]),
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
}

function read(repo: string, tree: string): Record<string, string> {
  if (!TREE.test(tree)) {
    throw new Error("Expected an immutable tree");
  }
  return JSON.parse(git(repo, "show", `${tree}:${FILENAME}`));
}

function head(repo: string): string {
  return git(repo, "rev-parse", "HEAD^{tree}");
}

function commit(repo: string, message: string): string {
  git(repo, "add", "--", FILENAME);
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
  return head(repo);
}

async function prepare(home: string, repo: string): Promise<string> {
  git(home, "init", "--quiet", repo);
  const routes = { "/help": "/support", "/account": "/profile", "/billing": "/invoices" };
  await Bun.write(`${repo}/${FILENAME}`, JSON.stringify(routes));
  return commit(repo, "Seed routing table");
}

async function update(repo: string, base: string, destination: string): Promise<string> {
  if (base !== head(repo) || git(repo, "status", "--porcelain") !== "") {
    throw new Error("Workspace diverged before edit");
  }
  const routes = read(repo, base);
  const next = { ...routes };
  if (destination === "/signin") {
    next["/settings"] = destination;
  } else {
    next["/account"] = destination;
  }
  const proposed = JSON.stringify(next);
  await Bun.write(`${repo}/${FILENAME}`, proposed);
  const digest = git(repo, "hash-object", FILENAME);
  const tree = commit(repo, "Change account redirect");
  await Bun.write(`${repo}/.git/proposal`, digest);
  await Bun.write(`${repo}/.git/proposed-${tree}`, digest);
  return tree;
}

interface Report {
  subject: string;
  current: string;
  tree: string;
  suite: string;
  isComplete: boolean;
  hasPassed: boolean;
  split: string;
  code: string;
  proposed: string;
  applied: string;
  isBaselineClean: boolean;
  hasCompleteContributors: boolean;
  isUnassisted: boolean;
}

async function inspect(repo: string, subject: string, scenario: string): Promise<Report> {
  const current = head(repo);
  if (subject !== current) {
    throw new Error("Request was not bound to the edited tree");
  }
  const base = git(repo, "rev-parse", "HEAD^^{tree}");
  const baseline = read(repo, initialTree(repo));
  const baselineClean = baseline["/account"] === "/profile" && baseline["/help"] === "/support";
  let tree = current;
  if (scenario.endsWith("-stale")) {
    tree = base;
  }
  const routes = read(repo, tree);
  const checks = [routes["/account"] === "/settings", routes["/help"] === "/support"];
  let suite = "routes@1";
  if (scenario.endsWith("-other-suite")) {
    suite = "syntax@1";
    checks.splice(
      0,
      checks.length,
      Object.keys(routes).every((key) => key.startsWith("/")),
    );
  }
  if (scenario.endsWith("-partial")) {
    checks.pop();
  }
  const complete = checks.length === 2;
  const passed = checks.every(Boolean);
  const applied = git(repo, "rev-parse", `${tree}:${FILENAME}`);
  const proposed = await Bun.file(`${repo}/.git/proposal`).text();
  const completeContributors =
    git(repo, "rev-list", "--count", "HEAD^..HEAD") === "1" && git(repo, "status", "--porcelain") === "";
  const unassisted = git(repo, "diff", "--name-only", base, tree) === FILENAME && proposed === applied;
  let split = "excluded";
  if (tree === current && complete && suite === "routes@1") {
    split = "train";
  }
  let code = "broken";
  if (passed) {
    code = "valid";
  }
  return {
    subject,
    current,
    tree,
    suite,
    isComplete: complete,
    hasPassed: passed,
    split,
    code,
    proposed,
    applied,
    isBaselineClean: baselineClean,
    hasCompleteContributors: completeContributors,
    isUnassisted: unassisted,
  };
}

// The independent suite inspects both revisions and the complete diff, including
// the billing route which is not one of the developer checks.
function independentlyValid(repo: string, subject: string): boolean {
  const parent = git(repo, "rev-parse", "HEAD^^{tree}");
  const original = read(repo, initialTree(repo));
  const actual = read(repo, subject);
  const expected: Record<string, string> = { ...original, "/account": "/settings" };
  if (read(repo, parent)["/account"] === "/settings") {
    expected["/settings"] = "/signin";
  }
  return (
    head(repo) === subject &&
    git(repo, "diff", "--name-only", parent, subject) === FILENAME &&
    git(repo, "status", "--porcelain") === "" &&
    original["/billing"] === "/invoices" &&
    original["/account"] === "/profile" &&
    Bun.deepEquals(actual, expected)
  );
}

function initialTree(repo: string): string {
  const first = git(repo, "rev-list", "--max-parents=0", "HEAD");
  return git(repo, "rev-parse", `${first}^{tree}`);
}

export { git, head, independentlyValid, initialTree, inspect, prepare, type Report, read, update };
