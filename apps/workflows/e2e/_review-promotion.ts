import { git, head, type Report } from "./_review-repository.ts";

const TARGET = "refs/heads/release";

interface Approval {
  expected: string;
  commit: string;
  subject: string;
}

interface Delivery {
  name: string;
  subject: string;
  kind: string | undefined;
  race: boolean;
}

function initializeTarget(repo: string): void {
  git(repo, "update-ref", TARGET, "HEAD");
}

async function authorize(repo: string, report: Report): Promise<void> {
  if (!report.passed || !report.complete || report.suite !== "routes@1" || report.tree !== head(repo)) {
    return;
  }
  const expected = git(repo, "rev-parse", TARGET);
  const commit = git(repo, "rev-parse", "HEAD");
  if (expected !== git(repo, "rev-parse", "HEAD^")) {
    throw new Error("Reviewed patch is not based on the current target");
  }
  await Bun.write(`${repo}/.git/approval`, JSON.stringify({ expected, commit, subject: report.tree }));
}

function advanceTarget(repo: string, approval: Approval): void {
  // Another writer lands a distinct revision after verification, before publication.
  const competing = git(
    repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "HEAD^1^{tree}", "-p", approval.expected, "-m", "Concurrent release",
  );
  git(repo, "update-ref", TARGET, competing, approval.expected);
}

interface Result {
  outcome: string;
  fields: Record<string, string>;
}

async function deliver(repo: string, input: Delivery): Promise<Result> {
  const { name, kind, subject, race } = input;
  if (name === "queue" && kind !== "green") {
    await Bun.write(`${repo}/.git/repair`, subject);
    return { outcome: "Queued", fields: { subject } };
  }
  const approval: Approval = await Bun.file(`${repo}/.git/approval`).json();
  if (name !== "promote" || kind !== "green" || approval.subject !== subject ||
      git(repo, "rev-parse", "HEAD") !== approval.commit || head(repo) !== subject) {
    throw new Error("Approval does not cover the submitted revision");
  }
  if (race) {
    advanceTarget(repo, approval);
  }
  const result = Bun.spawnSync(["git", "update-ref", TARGET, approval.commit, approval.expected], { cwd: repo });
  const current = git(repo, "rev-parse", TARGET);
  if (result.exitCode !== 0) {
    if (current === approval.expected || current === approval.commit ||
        !result.stderr.toString().includes(approval.expected)) {
      throw new Error(result.stderr.toString());
    }
    return { outcome: "Superseded", fields: { subject, current } };
  }
  if (current !== approval.commit) {
    throw new Error("Missing release receipt");
  }
  return { outcome: "Released", fields: { subject } };
}

export { authorize, deliver, initializeTarget, TARGET };
