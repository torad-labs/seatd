import { expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import type { Environment } from "./environment.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const script = "scripts/sweep-acp-model.ts";
const sizing = "scripts/host-sizing.ts";
const root = Bun.fileURLToPath(new URL("..", import.meta.url));
const env: Environment = {
  ...RUNNING_BUN_ENV,
  ...Object.fromEntries([
    ["ACP_SWEEP_SEEDS", "9"],
    ["ACP_SWEEP_RUNS", "1"],
    ["ACP_MODEL_PATH", "not-a-replay"],
  ]),
};
const NINE_SEEDS = 9;
const FAIL_FAST_BOUND_MS = 10_000;
const RESULT = /^seed (?<seed>-?\d+): 1 orderings hold every invariant/gmu;

test("a sweep covers distinct seeds beyond one batch and ignores an inherited replay path", async () => {
  const run = await runToEnd([process.execPath, script], { cwd: root, env });
  expect(run.exit, run.stdout + run.stderr).toBe(0);
  const seeds = [...run.stdout.matchAll(RESULT)].map((match) => match.groups?.seed);
  expect(seeds).toHaveLength(NINE_SEEDS);
  expect(new Set(seeds).size).toBe(NINE_SEEDS);
  expect(run.stdout).toContain("9 of 9 seeds held");
});

test("a green Bun exit with no matching property is not a successful sweep", async () => {
  const files = {
    [script]: await Bun.file(root + script).text(),
    [sizing]: await Bun.file(root + sizing).text(),
    ".env.test": "ACP_MODEL_PATH=0:0\n",
    "apps/pipe/src/acp/acp-session-model.service.test.ts": [
      'import { expect, test } from "bun:test";',
      'test("every invariant holds elsewhere", () => {',
      "  expect(Bun.env.ACP_MODEL_PATH).toBeUndefined();",
      "});",
    ].join("\n"),
  };
  await withTree(files, async (cwd) => {
    const run = await runToEnd([process.execPath, script], { cwd, env });
    expect(run.exit).toBe(1);
    expect(run.stdout).toContain("no passing property");
    expect(run.stdout).toContain("0 of 9 seeds held");
  });
});

test("the first failing seed stops remaining and in-flight sibling seeds instead of waiting out the batch", async () => {
  const startedDir = "sibling.started";
  const failedDir = "first.failed";
  const files = {
    [script]: await Bun.file(root + script).text(),
    [sizing]: await Bun.file(root + sizing).text(),
    "apps/pipe/src/acp/acp-session-model.service.test.ts": [
      'import { test } from "bun:test";',
      'const seed = Bun.env.ACP_MODEL_SEED ?? "0";',
      'const runs = Bun.env.ACP_MODEL_RUNS ?? "1";',
      'test("every invariant holds (ACP_MODEL_SEED=" + seed + ", " + runs + " orderings)", async () => {',
      "  if (navigator.hardwareConcurrency > 1) {",
      `    const hasClaimedSibling = Bun.spawnSync(["mkdir", "${startedDir}"]).exitCode === 0;`,
      "    if (hasClaimedSibling) {",
      "      await Bun.sleep(25_000);",
      "      return;",
      "    }",
      "  }",
      `  const hasClaimedFailure = Bun.spawnSync(["mkdir", "${failedDir}"]).exitCode === 0;`,
      "  if (hasClaimedFailure) {",
      '    console.error("Counterexample: [\\"fast-fail\\"]");',
      '    console.error("Replay: ACP_MODEL_SEED=" + seed);',
      '    throw new Error("boom");',
      "  }",
      "  await Bun.sleep(25_000);",
      "}, 30_000);",
    ].join("\n"),
  };
  await withTree(files, async (cwd) => {
    const started = performance.now();
    const run = await runToEnd([process.execPath, script], { cwd, env });
    const elapsed = performance.now() - started;
    expect(run.exit).toBe(1);
    const hasStartedSibling =
      navigator.hardwareConcurrency <= 1 ||
      Bun.spawnSync(["test", "-d", `${cwd}/${startedDir}`]).exitCode === 0;
    expect(hasStartedSibling).toBe(true);
    expect(run.stdout).toContain("FAILED");
    expect(run.stdout).toContain("Counterexample:");
    expect(elapsed).toBeLessThan(FAIL_FAST_BOUND_MS);
  });
});
