import { expect, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, setUp, setUpGit, withTree } from "./_temp-tree.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";

const scripts = Bun.fileURLToPath(new URL(".", import.meta.url));
// The transport edge can acknowledge a submission, lose a worker, or deliver
// repeated logs. Neither an admission receipt nor a partial result is a proof.
const rig = `#!/usr/bin/env bash
set -eu
case "$OUTCOME" in
  queued) echo queued ;;
  *)
    count=\${!#}
    for ((i=1; i<=count; i++)); do
      seed=$(( $$ * 100 + i ))
      if [[ $OUTCOME == repeated ]]; then seed=$i; fi
      echo "seed $seed: 50000 orderings hold every invariant (1.0 s)"
    done
    if [[ $OUTCOME == lost && $count == 6 ]]; then exit 23; fi
    ;;
esac
`;

async function sweep(
  outcome: string,
): Promise<{ exit: number; stdout: string; stderr: string; sha: string }> {
  const pin = await Bun.file(`${scripts}../.tool-versions`).text();
  return await withTree({ "bin/rig": rig, ".tool-versions": pin }, async (cwd) => {
    await setUp(["chmod", "+x", "bin/rig"], { cwd });
    await commitOnMain(cwd);
    await setUpGit(cwd, "checkout", "-qb", "topic");
    await Bun.write(`${cwd}/change`, "candidate");
    await setUpGit(cwd, "add", "change");
    await setUpGit(cwd, "commit", "-qm", "new candidate");
    const sha = (await setUpGit(cwd, "rev-parse", "HEAD")).trim();
    const env = {
      ...RUNNING_BUN_ENV,
      ...Object.fromEntries([
        ["PATH", `${cwd}/bin:${RUNNING_BUN_ENV.PATH}`],
        ["OUTCOME", outcome],
        ["CANDIDATE", cwd],
      ]),
    };
    const result = await runToEnd(["bash", `${scripts}sweep-acp-model-rig.sh`], { cwd, env });
    return { ...result, sha };
  });
}

test("twenty distinct seed results and successful workers are both necessary for a sweep", async () => {
  const run = await sweep("complete");
  expect(run.exit, run.stdout + run.stderr).toBe(0);
  expect(run.stdout).toContain(`Session model sweep passed on ${run.sha}`);
  const invalid = await Promise.all(
    ["repeated", "lost", "queued"].map((outcome) => sweep(outcome)),
  );
  for (const result of invalid) {
    expect(result.exit, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).not.toContain("Session model sweep passed");
  }
});
