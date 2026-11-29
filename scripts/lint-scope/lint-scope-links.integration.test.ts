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
  test("leaves out a new link to a folder, which Biome given it would read through", async () => {
    const scope = await scopeAfter(TREE, async (tree) => {
      await changeOther(tree);
      await setUp(["ln", "-s", ".", `${tree}/src/linked.ts`], { cwd: tree });
    });

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) });
  });

  test("leaves out a new link that loops, which reaches no file, rather than fail on reading it", async () => {
    const scope = await scopeAfter(TREE, async (tree) => {
      await changeOther(tree);
      await setUp(["ln", "-s", "loop.ts", `${tree}/src/loop.ts`], { cwd: tree });
    });

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) });
  });

  for (const [what, alsoChanges] of [
    ["alone", (): Promise<void> => Promise.resolve()],
    ["beside a change to a file that holds one", changeOther],
  ] as const) {
    test(`lints the whole tree, rather than wait for a writer, when a tracked source becomes a FIFO, ${what}`, async () => {
      const scope = await scopeAfter(TREE, async (tree) => {
        await Bun.file(`${tree}/src/shape.ts`).delete();
        await setUp(["mkfifo", `${tree}/src/shape.ts`], { cwd: tree });
        await alsoChanges(tree);
      });

      // Bun resolves no import to a FIFO, so the files that import it, src/make.ts among them, go unfound.
      expect(scope).toEqual({ kind: "whole", why: FIFO_SHAPE });
    });
  }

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

  test("lints a new link to a file, which Biome lints through the link", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      setUp(["ln", "-s", "other.ts", `${tree}/src/linked.ts`], { cwd: tree }),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/linked.ts"]) });
  });
});

describe("biomeScope, on what git sees beside content", () => {
  test("lints a file changed in the second it was staged, which only its content tells", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      rewriteInStagedSecond(tree, { path: "src/other.ts", text: "export const other = 2;\n" }),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) });
  });

  test("leaves out a file whose stat alone changed, and leaves the checkout's index as it was", async () => {
    // git diff, finding the copy on disk the same as main's, would write the new stat into the index it read.
    const drawn = await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      await Bun.write(`${tree}/src/other.ts`, "export const other = 2;\n");
      await setUp(["touch", "-t", LONG_PAST, `${tree}/src/shape.ts`], { cwd: tree });
      const before = await Bun.file(`${tree}/.git/index`).bytes();
      const scope = unordered(await biomeScope(tree));
      return { scope, isIndexKept: Bun.deepEquals(before, await Bun.file(`${tree}/.git/index`).bytes()) };
    });

    expect(drawn).toEqual({
      scope: { kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) },
      isIndexKept: true,
    });
  });
});

describe("biomeScope, on the marks that tell git to take a file on disk as main's", () => {
  for (const mark of ["--assume-unchanged", "--skip-worktree"]) {
    test(`lints a file marked ${mark} that changed on disk, and its importers, leaving the mark`, async () => {
      const drawn = await withTree(TREE, async (tree) => {
        await commitOnMain(tree);
        await setUpGit(tree, "update-index", mark, "--", "src/shape.ts");
        await Bun.write(`${tree}/src/shape.ts`, 'export type Shape = "square";\n');
        const before = await Bun.file(`${tree}/.git/index`).bytes();
        const scope = unordered(await biomeScope(tree));
        return { scope, isIndexKept: Bun.deepEquals(before, await Bun.file(`${tree}/.git/index`).bytes()) };
      });

      expect(drawn).toEqual({
        scope: {
          kind: "paths",
          changed: 1,
          paths: new Set(["src/shape.ts", "src/make.ts", "src/caller.ts"]),
        },
        isIndexKept: true,
      });
    });
  }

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
