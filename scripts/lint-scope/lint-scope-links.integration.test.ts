import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { LONG_PAST, rewriteInStagedSecond, setUp, setUpGit, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { commitOnMain, scopeAfter, TREE, unordered } from "./_lint-scope-tree.ts";
import { biomeScope } from "./lint-scope.ts";

/**
 * Which files the check has Biome lint for a change to a path that holds no regular file, or one only git's view of
 * the index tells, read from real files and a real git repository written under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Why the scope is the whole tree once src/shape.ts, which src/make.ts imports, is a FIFO. */
const FIFO_SHAPE =
  "src/shape.ts holds no regular file now, and no import resolves to it, so the files importing it are unknown";

/** Changes src/other.ts, which src/again.ts re-exports. */
const changeOther = (tree: string): Promise<number> =>
  Bun.write(`${tree}/src/other.ts`, "export const other = 2;\n");

describe("biomeScope, on links and other paths that hold no regular file", () => {
  test("only a new link to a regular file is linted, never a folder or a loop", async () => {
    const scope = await scopeAfter(TREE, async (tree) => {
      await changeOther(tree);
      await setUp(["ln", "-s", ".", "src/folder.ts"], { cwd: tree });
      await setUp(["ln", "-s", "loop.ts", "src/loop.ts"], { cwd: tree });
      await setUp(["ln", "-s", "shape.ts", "src/linked.ts"], { cwd: tree });
    });

    expect(scope).toEqual({
      kind: "paths",
      changed: 2,
      paths: new Set(["src/linked.ts", "src/other.ts", "src/again.ts"]),
    });
  });

  test("a tracked FIFO forces a full check even alongside a changed regular file", async () => {
    const scope = await scopeAfter(TREE, async (tree) => {
      await Bun.file(`${tree}/src/shape.ts`).delete();
      await setUp(["mkfifo", `${tree}/src/shape.ts`], { cwd: tree });
      await changeOther(tree);
    });

    expect(scope).toEqual({ kind: "whole", why: FIFO_SHAPE });
  });

  test("lints a changed file's importers when the tree is reached through a symbolic link", async () => {
    // Bun resolves each import to its real path, which the tree's own path, through the link, is not.
    const scope = await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      await Bun.write(`${tree}/src/shape.ts`, 'export type Shape = "square";\n');
      const linked = `${tree}-linked`;
      await setUp(["ln", "-s", tree, linked], { cwd: tree });
      try {
        return unordered(await biomeScope(linked));
      } finally {
        await setUp(["rm", "--", linked], { cwd: tree });
      }
    });

    expect(scope).toEqual({
      kind: "paths",
      changed: 1,
      paths: new Set(["src/shape.ts", "src/make.ts", "src/caller.ts"]),
    });
  });
});

describe("biomeScope, on what git sees beside content", () => {
  test("preserves the index while detecting same-second and hidden edits but not stat changes", async () => {
    const files = { ...TREE, "src/stat.ts": "export const stat = 1;\n" };
    await withTree(files, async (tree) => {
      await commitOnMain(tree);
      await rewriteInStagedSecond(tree, { path: "src/other.ts", text: "export const other = 2;\n" });
      expect(unordered(await biomeScope(tree))).toEqual({
        kind: "paths",
        changed: 1,
        paths: new Set(["src/other.ts", "src/again.ts"]),
      });
      await setUpGit(tree, "update-index", "--assume-unchanged", "--", "src/shape.ts");
      await setUpGit(tree, "update-index", "--skip-worktree", "--", "src/other.ts");
      await Bun.write(`${tree}/src/shape.ts`, 'export type Shape = "square";\n');
      await Bun.write(`${tree}/src/other.ts`, "export const other = 3;\n");
      // git diff would refresh stat.ts in the index it reads.
      await setUp(["touch", "-t", LONG_PAST, "src/stat.ts"], { cwd: tree });
      const before = await Bun.file(`${tree}/.git/index`).bytes();
      expect(unordered(await biomeScope(tree))).toEqual({
        kind: "paths",
        changed: 2,
        paths: new Set(["src/shape.ts", "src/make.ts", "src/caller.ts", "src/other.ts", "src/again.ts"]),
      });
      expect(await Bun.file(`${tree}/.git/index`).bytes()).toEqual(before);
    });
  });

  test("keeps a sparse checkout's skip-worktree marks, so a path it leaves off disk is no deletion", async () => {
    const scope = await scopeAfter(TREE, async (tree) => {
      await setUpGit(tree, "config", "core.sparseCheckout", "true");
      await setUpGit(tree, "update-index", "--skip-worktree", "--", "src/shape.ts");
      await Bun.file(`${tree}/src/shape.ts`).delete();
      await changeOther(tree);
    });

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) });
  });
});
