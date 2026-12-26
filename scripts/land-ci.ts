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
const PULL_FIELDS = "{state,head:.head|{sha},base:.base|{sha,ref},mergeable,mergeSha:.merge_commit_sha}";
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/u;

interface Pull {
  readonly state: string;
  readonly head: { readonly sha: string };
  readonly base: { readonly ref: string; readonly sha: string };
  readonly mergeable: boolean | null;
  readonly mergeSha: string | null;
}

interface WorkflowRun {
  readonly id: number;
  readonly displayTitle: string;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
}

interface Job {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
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

function api<T>(path: string, fields: string): T {
  return JSON.parse(read(["gh", "api", path, "--hostname", "github.com", "--jq", fields]));
}

function bothPassed(run: WorkflowRun, jobs: Job[], sha: string): boolean {
  for (const job of jobs) {
    if (
      job.status === "completed" &&
      job.conclusion !== "success" &&
      (job.conclusion !== "skipped" || PLATFORMS.includes(job.name))
    ) {
      throw new Error(`${job.name}: ${job.conclusion?.toUpperCase()} on ${sha}`);
    }
  }
  const passed = PLATFORMS.every((name) => {
    const matches = jobs.filter((job) => job.name === name);
    return matches.length === 1 && matches[0]?.status === "completed" && matches[0].conclusion === "success";
  });
  if (run.status === "completed" && (run.conclusion !== "success" || !passed)) {
    throw new Error(`CI run ${run.id} ended without two passing platform checks on ${sha}`);
  }
  return passed;
}

// The PR rollup can lag a suite completion. Read the workflow and its jobs directly on that
// notification, without waiting for an unrelated workflow to finish and send another event.
function platformsPassed(url: string, sha: string): boolean {
  const [, , , owner, repo, , number] = url.split("/");
  const root = `repos/${owner}/${repo}`;
  const pr = api<Pull>(`${root}/pulls/${number}`, PULL_FIELDS);
  if (pr.head.sha !== sha || head() !== sha) {
    throw new Error(`Stale candidate: expected ${sha}, PR has ${pr.head.sha}. Recheck the new head.`);
  }
  if (pr.state !== "open" || pr.base.ref !== "main" || pr.mergeable === false) {
    throw new Error(
      `PR is not open against main without conflicts: ${pr.state} ${pr.base.ref} ${pr.mergeable}`,
    );
  }
  const { runs } = api<{ runs: WorkflowRun[] }>(
    `${root}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}`,
    "{runs:[.workflow_runs[] | {id,headSha:.head_sha,displayTitle:.display_title,status,conclusion}]}",
  );
  const prefix = `CI #${number} `;
  const run = runs.find(
    (candidate) => candidate.headSha === sha && candidate.displayTitle.startsWith(prefix),
  );
  if (run === undefined) {
    return false;
  }
  const { jobs, count } = api<{ jobs: Job[]; count: number }>(
    `${root}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
    "{count:.total_count,jobs:[.jobs[] | {name,status,conclusion}]}",
  );
  if (!bothPassed(run, jobs, sha)) {
    return false;
  }
  const current = api<Pull>(`${root}/pulls/${number}`, PULL_FIELDS);
  const main = api<{ sha: string }>(`${root}/commits/main`, "{sha}");
  if (
    count !== jobs.length ||
    current.head.sha !== sha ||
    current.state !== "open" ||
    current.base.ref !== "main" ||
    main.sha !== current.base.sha ||
    current.mergeable !== true ||
    run.displayTitle !== `${prefix}${main.sha} ${current.mergeSha}` ||
    head() !== sha
  ) {
    throw new Error(`Incomplete or stale CI evidence for ${sha}. Check the current base and merge commit.`);
  }
  return true;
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
