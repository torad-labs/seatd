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
  "event listen")
    if ! test -f next; then exit 0; fi
    mkfifo hold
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
}

async function observe(
  scenario: Scenario,
): Promise<{ exit: number; stdout: string; stderr: string; sha: string }> {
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
    const env = withVariable(RUNNING_BUN_ENV, ["PATH", `${cwd}/bin:${RUNNING_BUN_ENV.PATH}`]);
    return { ...(await runToEnd([process.execPath, script, url], { cwd, env })), sha };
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
