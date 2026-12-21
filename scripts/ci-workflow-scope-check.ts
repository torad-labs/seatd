// Evaluates the pull request workflow scope for `.github/workflows/ci.yml` and `.github/workflows/macos-packaged.yml`.
// Non-pull-request events always run the full checks. Prose-only pull requests run `git diff --check` here and fail
// immediately on trailing whitespace or merge-conflict markers.

import { evaluatePullRequestScope, type WorkflowScope } from "./ci-workflow-scope.ts";

const ROOT: string = Bun.fileURLToPath(new URL("..", import.meta.url));

async function writeOutputs(scope: WorkflowScope): Promise<void> {
  console.log(`workflow scope: ci=${scope.ci} packaged=${scope.packaged} (${scope.reason})`);
  const outputFile = Bun.env.GITHUB_OUTPUT;
  if (outputFile !== undefined && outputFile !== "") {
    let existing = "";
    if (await Bun.file(outputFile).exists()) {
      existing = await Bun.file(outputFile).text();
    }
    await Bun.write(outputFile, `${existing}ci=${scope.ci}\npackaged=${scope.packaged}\n`);
  }
}

const eventName: string = Bun.env.GITHUB_EVENT_NAME ?? "";
if (eventName === "pull_request") {
  const evaluated = await evaluatePullRequestScope({
    cwd: ROOT,
    baseSha: Bun.env.PULL_BASE_SHA ?? "",
    headSha: Bun.env.PULL_HEAD_SHA ?? "",
  });
  if ("fault" in evaluated) {
    console.error(`prose diff check failed:\n${evaluated.fault}`);
    process.exitCode = 1;
  } else {
    await writeOutputs(evaluated);
  }
} else {
  await writeOutputs({
    ci: "full",
    packaged: "run",
    reason: `event ${eventName || "local"} always runs full checks`,
  });
}
