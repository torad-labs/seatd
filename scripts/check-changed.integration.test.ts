import { expect, setDefaultTimeout, test } from "bun:test";
import { commitOnMain, RUNNING_BUN_ENV, setUp, setUpGit, withTree } from "./_temp-tree.ts";
import {
  changedFiles,
  digestsOf,
  haveTestsPassed,
  passedFiles,
  staticCommands,
  testsHere,
  testsOf,
} from "./check-changed.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const CHECK = Bun.fileURLToPath(new URL("check-changed.ts", import.meta.url));
const shape = "packages/a/src/shape.ts";
const caller = "apps/b/src/make.ts";
const tree = {
  [shape]: 'export type Shape = "round";',
  "packages/a/src/shape.test.ts": "",
  "packages/a/src/shape.integration.test.ts": "",
  [caller]:
    'import type { Shape } from "../../../packages/a/src/shape.ts"; export const made: Shape = "round";',
  "apps/b/src/make.test.ts": "",
  "tsconfig.json": "{}",
};

test("a change is checked with its own files and tests, never with the files that import it", async () => {
  await withTree(tree, async (root) => {
    await commitOnMain(root);
    await setUpGit(root, "checkout", "-qb", "topic");
    await Bun.write(`${root}/${shape}`, 'export type Shape = "square";');
    const changed = changedFiles(root);
    expect(changed).toEqual([shape]);
    expect(await testsOf(root, changed)).toEqual([
      "packages/a/src/shape.test.ts",
      "packages/a/src/shape.integration.test.ts",
    ]);
    const commands = await staticCommands(root, changed);
    expect(commands.flat()).toContain(shape);
    expect(commands.flat()).not.toContain(caller);
  });
});

test("committed, new and deleted files all count, and a settings change never widens the check", async () => {
  await withTree(tree, async (root) => {
    await commitOnMain(root);
    await setUpGit(root, "checkout", "-qb", "topic");
    await Bun.write(`${root}/tsconfig.json`, '{"include":[]}');
    await setUpGit(root, "commit", "-qam", "settings");
    await Bun.write(`${root}/apps/b/src/fresh.ts`, "export const fresh = 1;");
    await setUpGit(root, "rm", "-q", caller);
    const changed = changedFiles(root);
    expect(new Set(changed)).toEqual(new Set(["tsconfig.json", "apps/b/src/fresh.ts", caller]));
    expect(await testsOf(root, changed)).toEqual(["apps/b/src/make.test.ts"]);
    const biome = (await staticCommands(root, changed)).find((command) => command.includes("biome"));
    expect(biome).toContain("tsconfig.json");
    expect(biome).not.toContain(caller);
    expect(biome).not.toContain(".");
  });
});

test("the tree's own repository is read, with the caller's Git config but not a hook's repository or index", async () => {
  await withTree(tree, async (root) => {
    await commitOnMain(root);
    await Bun.write(`${root}/apps/b/src/fresh.ts`, "export const fresh = 1;");
    // Only the supplied Git config excludes scratch.ts.
    await Bun.write(`${root}/scratch.ts`, "export const scratch = 1;");
    await Bun.write(`${root}/.git/excluded`, "scratch.ts\n");
    const hook = Object.fromEntries([
      ["GIT_DIR", "/nonexistent"],
      ["GIT_WORK_TREE", "/nonexistent"],
      ["GIT_INDEX_FILE", "/nonexistent"],
      ["GIT_CONFIG_COUNT", "1"],
      ["GIT_CONFIG_KEY_0", "core.excludesFile"],
      ["GIT_CONFIG_VALUE_0", `${root}/.git/excluded`],
    ]);
    const script = `import { changedFiles } from ${JSON.stringify(CHECK)}; console.log(JSON.stringify(changedFiles(${JSON.stringify(root)})));`;
    const printed = await setUp([process.execPath, "-e", script], {
      cwd: root,
      env: { ...RUNNING_BUN_ENV, ...hook },
    });
    expect(JSON.parse(printed)).toEqual(["apps/b/src/fresh.ts"]);
  });
});

test("a test that passed is owed again only when it or its own source changes", async () => {
  const mine = "packages/a/src/shape.test.ts";
  await withTree(tree, async (root) => {
    const before = await digestsOf(root, [mine]);
    await Bun.write(`${root}/${caller}`, "export const made = 1;");
    expect(await digestsOf(root, [mine])).toEqual(before);
    await Bun.write(`${root}/${shape}`, 'export type Shape = "square";');
    expect(await digestsOf(root, [mine])).not.toEqual(before);
  });
});

test("a change that owes only the other platform's tests passes, and a test of this one is never left out", async () => {
  const [other = ""] = ["linux", "darwin"].filter((name) => name !== process.platform);
  const ofBun = 'import { test } from "bun:test";';
  const ofTheOther = `import { describe, test } from "../_${other}-tests.ts";`;
  const ofTheOtherPackage = `import { afterAll, test } from "@seatd/host/_${other}-tests";`;
  const block = `testsOn("${other}", () => {\n  test("a", run);\n});`;
  const theirs = {
    "block.test.ts": [ofBun, block],
    "blocks.test.ts": [ofBun, "beforeAll(open);", block, block],
    "whole.test.ts": [ofTheOther, 'describe("a", () => {\n  test("b", run);\n});'],
    "package.test.ts": [ofTheOtherPackage, "afterAll(close);", 'test("a", run);'],
  };
  const ours = {
    "plain.test.ts": [ofBun],
    "beside.test.ts": [ofBun, block, 'test("b", run);'],
    "each.test.ts": [ofBun, block, 'test.each([1])("b", run);'],
    "both.test.ts": [ofBun, block, block.replace(other, process.platform)],
    "contract.test.ts": [ofBun, block, "leaseContract(open);"],
    "whole-contract.test.ts": [ofTheOther, "leaseContract(open);"],
    "expects.test.ts": [ofBun, `import { expect } from "../_${other}-tests.ts";`, 'test("b", run);'],
    "package-expects.test.ts": [
      ofBun,
      `import { expect } from "@seatd/host/_${other}-tests";`,
      'test("b", run);',
    ],
  };
  const files = Object.entries({ ...theirs, ...ours }).map(([path, lines]) => [path, lines.join("\n")]);
  await withTree(Object.fromEntries(files), async (root) => {
    expect(await testsHere(root, [...Object.keys(theirs), ...Object.keys(ours)])).toEqual(Object.keys(ours));
    expect(await haveTestsPassed(root, Object.keys(theirs))).toBe(true);
    expect(await haveTestsPassed(root, Object.keys(theirs))).toBe(true);
  });
});

test("a file counts as passed only when each of its cases ran and passed", () => {
  const caseOf = (file: string, body: string): string =>
    `<testcase name="a case" file="${file}" line="1">${body}</testcase>`;
  const report = [
    caseOf("good.test.ts", ""),
    caseOf("bad.test.ts", ""),
    caseOf("bad.test.ts", '<failure message="no" />'),
    caseOf("left.test.ts", "<skipped />"),
  ].join("\n");
  expect(passedFiles(report)).toEqual(["good.test.ts"]);
});
