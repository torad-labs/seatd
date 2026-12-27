import { expect, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, setUp, setUpGit, withTree } from "./_temp-tree.ts";
import { withVariable } from "./environment.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";

const JOB_URL = "https://github.com/example/project/actions/runs/123/job/456";
const script = Bun.fileURLToPath(new URL("land-ci.ts", import.meta.url));
const url = "https://github.com/example/project/pull/543";
const linux = {
  workflowName: "CI",
  name: "Check (ubuntu-latest)",
  status: "COMPLETED",
  conclusion: "SUCCESS",
};
const mac: typeof linux = { ...linux, name: "Check (macos-latest)" };
const packaging = { workflowName: "Packaged", name: "Intel", status: "IN_PROGRESS", conclusion: undefined };

// A real child with an open stream even after the last check. No timeout or subsequent
// event to free a reader that waits for EOF. Only the GitHub boundary is substituted.
const github = `#!/bin/sh
set -eu
case "$1 $2" in
  "api repos/example/project/pulls/543") cat pull ;;
  "api repos/example/project/actions/workflows/ci.yml/runs?"*) cat runs ;;
  "api repos/example/project/actions/runs/123/jobs?"*) cat current ;;
  "api repos/example/project/commits/main") cat main ;;
  "api --include")
    if test -f signal-create; then kill -s "$(cat signal-create)" "$PPID"; fi
    if test -f limit; then
      echo 'gh: Subscription limit exceeded (HTTP 422)' >&2
      exit 1
    fi
    if test -f subscription; then
      status='200 OK'
    else
      status='201 Created'
      echo made > subscription
    fi
    printf 'HTTP/2.0 %s\\r\\nContent-Type: application/json\\r\\n\\r\\n{"id":"sub_1"}' "$status"
    ;;
  "event subscription") test "$3 $4" = "delete sub_1" && rm subscription ;;
  "event listen")
    test "$3 $4" = "--subscription sub_1"
    mkfifo hold
    if test -f signal-listen; then
      kill -s "$(cat signal-listen)" "$PPID"
      read -r unused <>hold
    fi
    if ! test -f next; then exit 0; fi
    if test -f changed; then mv changed pull; fi
    mv next current
    if test -f quiet; then
      read -r unused <>hold
      exit 0
    fi
    mv finished runs
    if test -f attach; then
      echo 'Stream attached' >&2
    else
      echo '{"data":{"conclusion":"success"}}'
    fi
    read -r unused <>hold
    ;;
  *) exit 2 ;;
esac
`;

function jobList(checks: readonly (typeof linux | typeof packaging)[]): string {
  const jobs = checks
    .filter((check) => check.workflowName === "CI")
    .map((check) => ({
      url: JOB_URL,
      name: check.name,
      status: check.status.toLowerCase(),
      conclusion: check.conclusion?.toLowerCase() ?? null,
    }));
  return JSON.stringify({ jobs, count: jobs.length });
}

interface Scenario {
  readonly title?: string;
  readonly main?: string;
  readonly checks: readonly (typeof linux | typeof packaging)[];
  readonly later?: readonly (typeof linux | typeof packaging)[];
  readonly isQuiet?: boolean;
  readonly isAttach?: boolean;
  readonly hasChanged?: boolean;
  /** Another session already listens to the same PR and events. */
  readonly isShared?: boolean;
  readonly isAtLimit?: boolean;
  /** A signal the script gets while gh creates the subscription or listens on it. */
  readonly stop?: { readonly name: "INT" | "TERM" | "HUP"; readonly during: "create" | "listen" };
}

async function setupStream(cwd: string, scenario: Scenario): Promise<void> {
  if (scenario.isQuiet === true) {
    await Bun.write(`${cwd}/quiet`, "yes");
  }
  if (scenario.isAttach === true) {
    await Bun.write(`${cwd}/attach`, "yes");
  }
  if (scenario.isShared === true) {
    await Bun.write(`${cwd}/subscription`, "another session's");
  }
  if (scenario.isAtLimit === true) {
    await Bun.write(`${cwd}/limit`, "yes");
  }
  if (scenario.stop) {
    await Bun.write(`${cwd}/signal-${scenario.stop.during}`, scenario.stop.name);
  }
}

async function observe(
  scenario: Scenario,
): Promise<{ exit: number; stdout: string; stderr: string; sha: string; hasSubscription: boolean }> {
  return await withTree({ "bin/gh": github }, async (cwd) => {
    await setUp(["chmod", "+x", "bin/gh"], { cwd });
    await commitOnMain(cwd);
    const sha = (await setUpGit(cwd, "rev-parse", "HEAD")).trim();
    const pr = {
      head: { sha },
      base: { ref: "main", sha: "base" },
      state: "open",
      mergeable: true,
      mergeSha: "merge",
    };
    await Bun.write(`${cwd}/pull`, JSON.stringify(pr));
    const workflow = {
      id: 123,
      headSha: sha,
      displayTitle: scenario.title ?? "CI #543 base merge",
      status: "completed",
      conclusion: "success",
    };
    const pending = { ...workflow, status: "in_progress", conclusion: null };
    await Bun.write(`${cwd}/runs`, JSON.stringify({ runs: [pending] }));
    await Bun.write(`${cwd}/finished`, JSON.stringify({ runs: [workflow] }));
    await Bun.write(`${cwd}/main`, JSON.stringify({ sha: scenario.main ?? "base" }));
    await Bun.write(`${cwd}/current`, jobList(scenario.checks));
    if (scenario.later) {
      await Bun.write(`${cwd}/next`, jobList(scenario.later));
      if (scenario.hasChanged === true) {
        await Bun.write(`${cwd}/changed`, JSON.stringify({ ...pr, head: { sha: "another-head" } }));
      }
    }
    await setupStream(cwd, scenario);
    const env = withVariable(RUNNING_BUN_ENV, ["PATH", `${cwd}/bin:${RUNNING_BUN_ENV.PATH}`]);
    const run = await runToEnd([process.execPath, script, url], { cwd, env });
    return { ...run, sha, hasSubscription: await Bun.file(`${cwd}/subscription`).exists() };
  });
}

test("CI signals both green checks immediately even when the event stream stays open and packaging is pending", async () => {
  const result = await observe({ checks: [linux], later: [linux, mac, packaging] });
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stdout).toContain(`CI passed on ${result.sha}`);
});

test("a check completed before the subscription attached needs no subsequent event", async () => {
  const result = await observe({ checks: [], later: [linux, mac], isAttach: true });
  expect(result.exit, result.stderr).toBe(0);
});

test("a success notice cannot approve a new head or turn a failed check green", async () => {
  const stale = await observe({ checks: [], later: [linux, mac], hasChanged: true });
  expect(stale.exit).not.toBe(0);
  expect(stale.stderr).toContain("Stale candidate");
  const red = await observe({ checks: [], later: [linux, { ...mac, conclusion: "FAILURE" }] });
  expect(red.exit).not.toBe(0);
  expect(red.stderr).toContain("Check (macos-latest): FAILURE");
});

test("missing, skipped, superseded and unrelated checks give no CI receipt", async () => {
  const results = await Promise.all([
    observe({ checks: [] }),
    observe({ checks: [linux, { ...mac, conclusion: "SKIPPED" }] }),
    observe({ checks: [linux, mac, { ...mac, status: "IN_PROGRESS" }] }),
    observe({ checks: [linux, { ...mac, workflowName: "Another" }] }),
  ]);
  for (const result of results) {
    expect(result.exit).not.toBe(0);
    expect(result.stdout).not.toContain("CI passed");
  }
});

test("the subscription a run made is gone however the run ends", async () => {
  const runs = await Promise.all([
    observe({ checks: [], later: [linux, mac] }),
    observe({ checks: [], later: [linux, { ...mac, conclusion: "FAILURE" }] }),
    observe({ checks: [], later: [linux, mac], hasChanged: true }),
    observe({ checks: [] }),
  ]);
  expect(runs.map((run) => run.exit)).toEqual([0, 1, 1, 1]);
  expect(runs.map((run) => run.hasSubscription)).toEqual([false, false, false, false]);
});

test("a run stopped by a signal removes its subscription and says CI was not judged", async () => {
  const runs = await Promise.all([
    observe({ checks: [], stop: { name: "INT", during: "listen" } }),
    observe({ checks: [], stop: { name: "TERM", during: "listen" } }),
    observe({ checks: [], stop: { name: "HUP", during: "listen" } }),
    observe({ checks: [], stop: { name: "TERM", during: "create" } }),
  ]);
  for (const run of runs) {
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain("before CI was judged");
    expect(run.hasSubscription).toBe(false);
  }
});

test("a subscription another session made is still there after the run", async () => {
  const passed = await observe({ checks: [], later: [linux, mac], isShared: true });
  expect(passed.exit, passed.stderr).toBe(0);
  expect(passed.hasSubscription).toBe(true);
  const stopped = await observe({ checks: [], isShared: true, stop: { name: "TERM", during: "listen" } });
  expect(stopped.hasSubscription).toBe(true);
});

test("at the subscription limit the error says no subscription was made and CI was not judged", async () => {
  const waiting = await observe({ checks: [], isAtLimit: true });
  expect(waiting.exit).not.toBe(0);
  expect(waiting.stderr).toContain("No GitHub event subscription could be made, so CI was not judged");
  expect(waiting.stderr).toContain("Subscription limit exceeded");
  const green = await observe({ checks: [linux, mac], isAtLimit: true });
  expect(green.exit, green.stderr).toBe(0);
});

test("two passing jobs from another PR, base or merge do not prove this candidate", async () => {
  for (const title of ["CI #544 base merge", "CI #543 old merge", "CI #543 base old"]) {
    const result = await observe({ checks: [linux, mac], title });
    expect(result.exit).not.toBe(0);
  }
  const moved = await observe({ checks: [linux, mac], main: "new" });
  expect(moved.stderr).toContain("stale CI evidence");
});

const SILENT_STREAM_LIMIT_MS = 20_000;
const failedShard: typeof linux = { ...linux, name: "Tests 7/7 (ubuntu-latest)", conclusion: "FAILURE" };
const busyShard: typeof linux = {
  ...mac,
  name: "Tests 9/9 (macos-latest)",
  status: "IN_PROGRESS",
  conclusion: "",
};

test(
  "a failed shard ends the watcher with its job link while a sibling and the silent suite stay open",
  async () => {
    const result = await observe({
      checks: [busyShard],
      later: [failedShard, busyShard],
      isQuiet: true,
    });
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain(`${failedShard.name}: FAILURE on ${result.sha}`);
    expect(result.stderr).toContain(JOB_URL);
    expect(result.stdout).not.toContain("CI passed");
    expect(result.hasSubscription).toBe(false);
  },
  SILENT_STREAM_LIMIT_MS,
);

test("a failed shard from a stale head, base or merge is not attributed to this candidate", async () => {
  const checks = [failedShard, busyShard];
  const results = await Promise.all([
    observe({ checks: [], later: checks, hasChanged: true }),
    observe({ checks, main: "advanced" }),
    observe({ checks, title: "CI #543 base previous" }),
  ]);
  for (const result of results) {
    expect(result.exit).toBe(1);
    expect(result.stderr.toLowerCase()).toContain("stale");
    expect(result.stderr).not.toContain(JOB_URL);
  }
});
