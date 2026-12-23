import { expect, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, setUp, setUpGit, withTree } from "./_temp-tree.ts";
import { withVariable } from "./environment.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";

const script = Bun.fileURLToPath(new URL("land-ci.ts", import.meta.url));
const url = "https://github.com/example/project/pull/543";
const linux = {
  workflowName: "CI",
  name: "Check (ubuntu-latest)",
  status: "COMPLETED",
  conclusion: "SUCCESS",
};
const mac: typeof linux = { ...linux, name: "Check (macos-latest)" };
const packaging = { workflowName: "Packaged", name: "Intel", status: "IN_PROGRESS" };

// A real child with an open stream even after the last check. No timeout or subsequent
// event to free a reader that waits for EOF. Only the GitHub boundary is substituted.
const github = `#!/bin/sh
set -eu
case "$1 $2" in
  "pr view") cat current ;;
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
    mv next current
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

interface Scenario {
  readonly checks: readonly unknown[];
  readonly later?: readonly unknown[];
  readonly isAttach?: boolean;
  readonly hasChanged?: boolean;
  /** Another session already listens to the same PR and events. */
  readonly isShared?: boolean;
  readonly isAtLimit?: boolean;
  /** A signal the script gets while gh creates the subscription or listens on it. */
  readonly stop?: { readonly name: "INT" | "TERM" | "HUP"; readonly during: "create" | "listen" };
}

async function observe(
  scenario: Scenario,
): Promise<{ exit: number; stdout: string; stderr: string; sha: string; hasSubscription: boolean }> {
  return await withTree({ "bin/gh": github }, async (cwd) => {
    await setUp(["chmod", "+x", "bin/gh"], { cwd });
    await commitOnMain(cwd);
    const sha = (await setUpGit(cwd, "rev-parse", "HEAD")).trim();
    const pr = { headRefOid: sha, baseRefName: "main", state: "OPEN", mergeable: "MERGEABLE" };
    await Bun.write(`${cwd}/current`, JSON.stringify({ ...pr, statusCheckRollup: scenario.checks }));
    if (scenario.later) {
      let headRefOid = sha;
      if (scenario.hasChanged === true) {
        headRefOid = "another-head";
      }
      await Bun.write(
        `${cwd}/next`,
        JSON.stringify({ ...pr, headRefOid, statusCheckRollup: scenario.later }),
      );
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
