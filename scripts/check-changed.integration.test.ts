import { expect, setDefaultTimeout, test } from "bun:test";
import { setUpGit, withTree } from "./_temp-tree.ts";
import {
  changedFiles,
  digestsOf,
  haveTestsPassed,
  isGatedElsewhere,
  passedFiles,
  staticCommands,
  testsOf,
} from "./check-changed.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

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

const ofBun = 'import { test } from "bun:test";';
const ofMac = 'import { describe, test } from "../_darwin-tests.ts";';
const macBlock = 'testsOn("darwin", () => {\n  test("a", run);\n});';

test.each([
  [true, [ofBun, macBlock]],
  [true, [ofBun, "setDefaultTimeout(1);", macBlock, macBlock]],
  [true, [ofMac, 'describe("a", () => {\n  test("b", run);\n});']],
  [false, [ofBun, macBlock, 'test("b", run);']],
  [false, [ofBun, macBlock, 'test.each([1])("b", run);']],
  [false, [ofBun, macBlock, 'testsOn("linux", () => {\n  test("b", run);\n});']],
  [false, [ofBun, macBlock, "leaseContract(open);"]],
  [false, [ofMac, "leaseContract(open);"]],
  [false, [ofBun, 'import { expect } from "../_darwin-tests.ts";', 'test("b", run);']],
  [false, [ofBun]],
])("a test file is left to a Mac: %p, %j", (isLeft, lines) => {
  expect(isGatedElsewhere(lines.join("\n"), "linux")).toBe(isLeft);
});

test("a change that owes only the other platform's tests passes here, each time it is checked", async () => {
  const onMac = "packages/a/src/mac.test.ts";
  const onLinux = "packages/a/src/linux.test.ts";
  const other = [onMac, onLinux].filter((path) => path.includes("mac") === (process.platform === "linux"));
  const files = {
    [onMac]: `${ofBun}\n${macBlock}`,
    [onLinux]: `${ofBun}\n${macBlock.replace("darwin", "linux")}`,
  };
  await withTree(files, async (root) => {
    expect(await haveTestsPassed(root, other)).toBe(true);
    expect(await haveTestsPassed(root, other)).toBe(true);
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
