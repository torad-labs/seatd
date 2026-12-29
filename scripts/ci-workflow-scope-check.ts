// Evaluates a pull request's scope for `.github/workflows/ci.yml` and `.github/workflows/macos-packaged.yml`, and
// prints it as their step's outputs. Prose-only pull requests run `git diff --check` here and fail immediately on
// trailing whitespace or merge-conflict markers.

import { evaluatePullRequestScope } from "./ci-workflow-scope.ts";

const scope = evaluatePullRequestScope({
  cwd: Bun.fileURLToPath(new URL("..", import.meta.url)),
  baseSha: Bun.env.PULL_BASE_SHA ?? "",
  headSha: Bun.env.PULL_HEAD_SHA ?? "",
});
if ("fault" in scope) {
  console.error(`prose diff check failed:\n${scope.fault}`);
  process.exitCode = 1;
} else {
  console.error(`workflow scope: ci=${scope.ci} packaged=${scope.packaged} (${scope.reason})`);
  console.log(`ci=${scope.ci}\npackaged=${scope.packaged}`);
}
