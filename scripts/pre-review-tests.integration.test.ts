import { expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const script = Bun.fileURLToPath(new URL("pre-review-tests.ts", import.meta.url));
const timings = "scripts/test-timings.json";
const imports = 'import { expect, test } from "bun:test";';
const slow = `${imports}\ntest("not in the quick run", () => expect(true).toBe(false));`;

const example = "apps/example.service.test.ts";
const unrelated = "apps/unrelated.test.ts";

async function review(unit: string, selected: string[] = []): Promise<{ exit: number; output: string }> {
  const files = {
    [timings]: '{"version":1,"files":{}}',
    ".env.test": "ACP_MODEL_PATH=0:0\n",
    [example]: `${imports}\n${unit}\n`,
    ...(selected.length > 0 && { [unrelated]: slow, "apps/empty.test.ts": "" }),
    "apps/edge.integration.test.ts": slow,
    "apps/browser.e2e.test.ts": slow,
  };
  return await withTree(files, async (cwd) => {
    const env = {
      ...RUNNING_BUN_ENV,
      ...Object.fromEntries([
        ["ACP_MODEL_PATH", "0:0"],
        ["ACP_MODEL_RUNS", "999999"],
      ]),
    };
    const result = await runToEnd([process.execPath, script, ...selected], { cwd, env });
    return { exit: result.exit, output: result.stdout + result.stderr };
  });
}

test("pre-review runs unit regressions without inheriting replay limits or running the slow suites", async () => {
  const run = await review(
    [
      'test("a fresh sample", () => {',
      "  expect(Bun.env.ACP_MODEL_PATH).toBeUndefined();",
      '  expect(Bun.env.ACP_MODEL_RUNS).toBe("50");',
      "  expect(Bun.env.ACP_QUIET_SEED).toBe(Bun.env.ACP_MODEL_SEED);",
      "  expect(Bun.env.ACP_QUIET_SEED).toBeDefined();",
      "});",
    ].join("\n"),
  );
  expect(run.exit, run.output).toBe(0);
  expect(run.output).toContain("tests reported: 1, skipped or todo: 0, failed: 0");
});

test("only the selected file runs, and its own failure still blocks review", async () => {
  const good = 'test("chosen", () => expect(1).toBe(1));';
  const run = await review(good, [example]);
  expect(run.exit, run.output).toBe(0);
  expect(run.output).toContain("tests reported: 1, skipped or todo: 0, failed: 0");
  const failed = await review(good, [unrelated]);
  expect(failed.exit).not.toBe(0);
  expect(failed.output).toContain("not in the quick run");
});

test("one green file cannot cover for another selected file that reported nothing", async () => {
  const run = await review('test("chosen", () => {});', [example, "apps/empty.test.ts"]);
  expect(run.exit).not.toBe(0);
  expect(run.output).toContain("apps/empty.test.ts");
});

test("a failing unit case refuses review and identifies the regression", async () => {
  const run = await review('test("late reply settles twice", () => expect(2).toBe(1));');
  expect(run.exit).not.toBe(0);
  expect(run.output).toContain("late reply settles twice");
});

test("a skipped regression refuses review even when Bun exits zero", async () => {
  const run = await review('test("works", () => {}); test.skip("replay after close", () => {});');
  expect(run.exit).not.toBe(0);
  expect(run.output).toContain("replay after close");
});

test("an empty unit suite cannot authorize review", async () => {
  const run = await review("");
  expect(run.exit).not.toBe(0);
});
