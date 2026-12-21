import { expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import type { Environment } from "./environment.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const script = "scripts/sweep-acp-model.ts";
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
  const sizing = "scripts/host-sizing.ts";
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
