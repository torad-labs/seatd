// One completion signal for the owner, not a merge or a substitute for independent review.
// gh sends a notice on stderr on each attach, including reconnects. Read the live PR then
// as well as on events: notifications during a disconnection aren't replayed.
import { printedLine, programRun } from "./program-run.ts";

const PLATFORMS = ["Check (ubuntu-latest)", "Check (macos-latest)"];
const EVENTS = ["check_suite.status.changed", "head.changed", "state.changed", "merge_conflict"]
  .map((kind) => `com.github.pull_request.${kind}.v1`)
  .join(",");
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/u;

interface Check {
  readonly workflowName?: string;
  readonly name?: string;
  readonly status?: string;
  readonly conclusion?: string;
}

interface Pull {
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly state: string;
  readonly mergeable: string;
  readonly statusCheckRollup: readonly Check[];
}

function read(command: string[]): string {
  const run = programRun(command, { cwd: process.cwd(), env: Bun.env });
  if (!run.hasSucceeded) {
    throw new Error(run.said || `${command[0]} failed`);
  }
  return printedLine(run);
}

function head(): string {
  return read(["git", "rev-parse", "--verify", "HEAD"]);
}

function platformsPassed(url: string, sha: string): boolean {
  const fields = "headRefOid,baseRefName,state,mergeable,statusCheckRollup";
  const pr: Pull = JSON.parse(read(["gh", "pr", "view", url, "--json", fields]));
  if (pr.headRefOid !== sha || head() !== sha) {
    throw new Error(`Stale candidate: expected ${sha}, PR has ${pr.headRefOid}. Recheck the new head.`);
  }
  if (pr.state !== "OPEN" || pr.baseRefName !== "main" || pr.mergeable === "CONFLICTING") {
    throw new Error(
      `PR is not open against main without conflicts: ${pr.state} ${pr.baseRefName} ${pr.mergeable}`,
    );
  }
  const checks = (pr.statusCheckRollup ?? []).filter((check) => check.workflowName === "CI");
  for (const check of checks) {
    if (
      check.status === "COMPLETED" &&
      check.conclusion !== "SUCCESS" &&
      (check.conclusion !== "SKIPPED" || PLATFORMS.includes(check.name ?? ""))
    ) {
      throw new Error(`${check.name}: ${check.conclusion} on ${sha}`);
    }
  }
  return PLATFORMS.every((name) => {
    const matches = checks.filter((check) => check.name === name);
    return (
      matches.length > 0 &&
      matches.every((check) => check.status === "COMPLETED" && check.conclusion === "SUCCESS")
    );
  });
}

async function waitForPlatforms(url: string, sha: string): Promise<void> {
  if (platformsPassed(url, sha)) {
    return;
  }
  const listener = Bun.spawn(["gh", "event", "listen", "--resource", url, "--event", EVENTS, "--follow"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let passed = false;
  // The stream is just a wake-up. A split or duplicate notice cannot provide evidence.
  // Own the listener directly: breaking out of a shell pipeline can leave --follow
  // alive until the next event (or a much later timeout), even after green.
  function refresh(): void {
    if (!passed && platformsPassed(url, sha)) {
      passed = true;
      listener.kill();
    }
  }
  try {
    await Promise.all([
      listener.stdout.pipeTo(new WritableStream({ write: refresh })),
      listener.stderr.pipeTo(
        new WritableStream({
          write(chunk: Uint8Array): void {
            process.stderr.write(chunk);
            refresh();
          },
        }),
      ),
    ]);
    if (!passed) {
      throw new Error(`GitHub event stream ended without both platform checks passing on ${sha}`);
    }
  } finally {
    if (listener.exitCode === null) {
      listener.kill();
    }
    await listener.exited;
  }
}

const [pullRequest, extra] = Bun.argv.slice(2);
if (pullRequest === undefined || extra !== undefined || !PR_URL.test(pullRequest)) {
  console.error("Usage: bun run land:ci https://github.com/OWNER/REPO/pull/NUMBER");
  process.exitCode = 2;
} else {
  const sha = head();
  console.log(`Checking Linux and macOS on ${sha}`);
  await waitForPlatforms(pullRequest, sha);
  console.log(
    `Linux and macOS CI passed on ${sha}. Confirm independent review and applicable proofs before merging.`,
  );
}
