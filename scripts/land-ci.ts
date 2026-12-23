// One completion signal for the owner, not a merge or a substitute for independent review.
// gh sends a notice on stderr on each attach, including reconnects. Read the live PR then
// as well as on events: notifications during a disconnection aren't replayed.
import { printedLine, programRun } from "./program-run.ts";

const PLATFORMS = ["Check (ubuntu-latest)", "Check (macos-latest)"];
const EVENTS = ["check_suite.status.changed", "head.changed", "state.changed", "merge_conflict"].map(
  (kind) => `com.github.pull_request.${kind}.v1`,
);
const CREATED = /^HTTP\/\S+ 201 /u;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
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

interface Subscription {
  readonly id: string;
  readonly isOwn: boolean;
}

// Detached: a terminal's Ctrl-C goes to its whole process group, and one that cut off a create or a delete
// halfway would leave the subscription behind.
async function subscriptionRequest(
  args: string[],
): Promise<{ hasSucceeded: boolean; out: string; said: string }> {
  const request = Bun.spawn(["gh", ...args], { detached: true, stdout: "pipe", stderr: "pipe" });
  const [out, said, code] = await Promise.all([
    new Response(request.stdout).text(),
    new Response(request.stderr).text(),
    request.exited,
  ]);
  return { hasSucceeded: code === 0, out, said: said.trim() };
}

// GitHub gives back the account's existing subscription for the same PR and events, which another session may be
// listening on. Only the status tells the two apart, 201 for a new one and 200 for an existing one, and
// `gh event subscription create` doesn't print it.
async function subscribe(url: string, sha: string): Promise<Subscription> {
  const types = EVENTS.flatMap((type) => ["-f", `event_types[]=${type}`]);
  const made = await subscriptionRequest([
    "api",
    "--include",
    "/event-subscriptions",
    "-f",
    `resource_url=${url}`,
    ...types,
  ]);
  if (!made.hasSucceeded) {
    throw new Error(
      `No GitHub event subscription could be made, so CI was not judged on ${sha}: ${made.said}`,
    );
  }
  const { id }: { id: string } = JSON.parse(made.out.slice(made.out.indexOf("{")));
  return { id, isOwn: CREATED.test(made.out) };
}

async function unsubscribe(id: string): Promise<void> {
  const removed = await subscriptionRequest(["event", "subscription", "delete", id]);
  if (!removed.hasSucceeded) {
    console.error(`Event subscription ${id} was not deleted: ${removed.said}`);
  }
}

async function listenForPlatforms(
  id: string,
  { url, sha, stop }: { url: string; sha: string; stop: AbortSignal },
): Promise<void> {
  const listener = Bun.spawn(["gh", "event", "listen", "--subscription", id, "--follow"], {
    stdout: "pipe",
    stderr: "pipe",
    signal: stop,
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
      throw new Error(`GitHub event stream ended before CI was judged on ${sha}`);
    }
  } finally {
    if (listener.exitCode === null) {
      listener.kill();
    }
    await listener.exited;
  }
}

async function waitForPlatforms(url: string, sha: string): Promise<void> {
  if (platformsPassed(url, sha)) {
    return;
  }
  // From before the subscription exists until it is gone, a signal ends the wait, not this process.
  const stop = new AbortController();
  for (const name of STOP_SIGNALS) {
    process.on(name, () => stop.abort(new Error(`Stopped by ${name} before CI was judged on ${sha}`)));
  }
  const { id, isOwn } = await subscribe(url, sha);
  try {
    await listenForPlatforms(id, { url, sha, stop: stop.signal });
  } catch (error) {
    stop.signal.throwIfAborted();
    throw error;
  } finally {
    if (isOwn) {
      await unsubscribe(id);
    }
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
