import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "../../packages/host/src/_platform-tests.ts";
import { setUp, setUpGit, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { scopeAfter, TREE, unordered } from "./_lint-scope-tree.ts";
import { biomeScope, lintScope } from "./lint-scope.ts";
import { treeTexts } from "./tree-texts.ts";

/**
 * Which files the check has Biome lint for a change, read from real files and a real git repository written
 * under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

describe("lintScope", () => {
  test("adds every file that imports a changed one, through type-only imports and through others", async () => {
    const scope = await withTree(TREE, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(TREE), changed: ["src/shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["src/caller.ts", "src/make.ts", "src/shape.ts"]));
  });

  test("adds the importers of a tree named with a slash at its end, as a script's own folder URL is", async () => {
    const scope = await withTree(TREE, (tree) =>
      lintScope(treeTexts(`${tree}/`), { sources: Object.keys(TREE), changed: ["src/shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["src/caller.ts", "src/make.ts", "src/shape.ts"]));
  });

  test("adds a file that re-exports a changed one", async () => {
    const scope = await withTree(TREE, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(TREE), changed: ["src/other.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["src/again.ts", "src/other.ts"]));
  });

  test("ends on an import cycle", async () => {
    const files = {
      "a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
      "b.ts": 'import { a } from "./a.ts";\nexport const b = () => a;\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["a.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["a.ts", "b.ts"]));
  });
});

describe("biomeScope, on the files a change reaches", () => {
  test("lints a changed file and its importers, committed or not", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      Bun.write(`${tree}/src/make.ts`, "export function make() {}\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/make.ts", "src/caller.ts"]) });
  });

  test("lints a changed file whose name is not ASCII, by the name it has", async () => {
    const files = { ...TREE, "src/caf\u00E9.ts": "export const cafe = 1;\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/caf\u00E9.ts`, "export const cafe = 2;\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/caf\u00E9.ts"]) });
  });

  test("lints a new untracked file", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      Bun.write(`${tree}/src/new.ts`, "export const added = 1;\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/new.ts"]) });
  });

  test("lints a new file whose name begins with a byte order mark, by the name it has", async () => {
    // The only untracked file, so its name begins git's output, where a decoder drops the mark by default.
    const scope = await scopeAfter(TREE, (tree) =>
      Bun.write(`${tree}/\uFEFFseat.ts`, "export const seat = 1;\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["\uFEFFseat.ts"]) });
  });
});

describe("biomeScope, on names git would print quoted", () => {
  test("lints a changed file whose name holds a line feed, by the name it has", async () => {
    const files = { ...TREE, "src/a\nb.ts": "export const ab = 1;\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/a\nb.ts`, "export const ab = 2;\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/a\nb.ts"]) });
  });

  test("lints a new file whose name holds a line feed, which main lacks", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      Bun.write(`${tree}/src/c\nd.ts`, "export const cd = 1;\n"),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/c\nd.ts"]) });
  });
});

describe("biomeScope, on the whole tree", () => {
  test("lints the whole tree when no path that changed holds a regular file, since main is never taken as linted", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      setUp(["ln", "-s", ".", `${tree}/src/linked.ts`], { cwd: tree }),
    );

    expect(scope).toEqual({
      kind: "whole",
      why: "no path that changed against main holds a regular file, and main's own state is never taken as linted",
    });
  });

  test("lints the whole tree when nothing changed against main, whose own state is never taken as linted", async () => {
    const scope = await scopeAfter(TREE, async () => {
      // the working tree stays as main has it
    });

    expect(scope).toEqual({
      kind: "whole",
      why: "nothing changed against main, and main's own state is never taken as linted",
    });
  });

  test("lints the whole tree when git cannot list what changed", async () => {
    const scope = await scopeAfter(TREE, (tree) => Bun.write(`${tree}/.git/index`, "not an index"));

    expect(scope).toEqual({ kind: "whole", why: "git could not list the files changed against main" });
  });

  // A name in bytes that are not UTF-8 is Linux's alone: macOS's file systems refuse it ("Illegal byte sequence").
  testsOn("linux", () => {
    test("lints the whole tree when a changed file's name is not UTF-8, which no path handed to Biome can spell", async () => {
      // The byte 0xE9 alone, é in Latin-1, which Linux takes in a name. Only a shell's printf writes it as one byte.
      const scope = await scopeAfter(TREE, (tree) =>
        setUp(["sh", "-c", 'printf "export const cafe = 1;\\n" > "src/caf$(printf "\\351").ts"'], {
          cwd: tree,
        }),
      );

      expect(scope).toEqual({
        kind: "whole",
        why: "git named a file in bytes that are not UTF-8, which no path a script hands on can spell",
      });
    });
  });

  test("lints the whole tree when git cannot read what a changed file held on main", async () => {
    // The change is staged, so git lists it by its objects' ids without reading main's copy, which is then lost.
    const scope = await scopeAfter(TREE, async (tree) => {
      const blob = (await setUpGit(tree, "rev-parse", "main:src/other.ts")).trim();
      await Bun.write(`${tree}/src/other.ts`, "export const other = 2;\n");
      await setUpGit(tree, "add", "--", "src/other.ts");
      await Bun.file(`${tree}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`).delete();
    });

    expect(scope).toEqual({ kind: "whole", why: "git could not read the changed files as main holds them" });
  });
});

describe("biomeScope, on a change that moves what every file is held to", () => {
  test("lints the whole tree when a nested Biome config changes", async () => {
    const scope = await scopeAfter({ ...TREE, "src/biome.jsonc": "{}\n" }, (tree) =>
      Bun.write(`${tree}/src/biome.jsonc`, '{ "root": false }\n'),
    );

    expect(scope).toEqual({ kind: "whole", why: "src/biome.jsonc changed" });
  });

  test("lints the whole tree when the root Biome config, under its hidden name, changes", async () => {
    const scope = await scopeAfter({ ...TREE, ".biome.jsonc": "{}\n" }, (tree) =>
      Bun.write(`${tree}/.biome.jsonc`, '{ "formatter": { "lineWidth": 80 } }\n'),
    );

    expect(scope).toEqual({ kind: "whole", why: ".biome.jsonc changed" });
  });

  test("lints the whole tree when a TypeScript config changes", async () => {
    const files = { ...TREE, "src/tsconfig.json": "{}\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/tsconfig.json`, '{ "strict": true }\n'),
    );

    expect(scope).toEqual({ kind: "whole", why: "src/tsconfig.json changed" });
  });

  test("lints the whole tree when bun.lock changes", async () => {
    const files = { ...TREE, "bun.lock": "{}\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/bun.lock`, '{ "lockfileVersion": 1 }\n'),
    );

    expect(scope).toEqual({ kind: "whole", why: "bun.lock changed" });
  });

  test("lints the whole tree when there is no main to compare with", async () => {
    const scope = await withTree(TREE, async (tree) => {
      await setUpGit(tree, "init", "-q", "-b", "trunk");
      return unordered(await biomeScope(tree));
    });

    expect(scope).toEqual({ kind: "whole", why: "no main to compare with" });
  });
});

describe("biomeScope, on a path whose file left it or turned into a link", () => {
  test("lints the whole tree when a file becomes a link, whose importers the import graph files under its target", async () => {
    const files = { ...TREE, "src/shape-v2.ts": 'export type Shape = "square";\n' };
    const scope = await scopeAfter(files, async (tree) => {
      await Bun.file(`${tree}/src/shape.ts`).delete();
      await setUp(["ln", "-s", "shape-v2.ts", `${tree}/src/shape.ts`], { cwd: tree });
    });

    expect(scope).toEqual({
      kind: "whole",
      why: "src/shape.ts is a symbolic link that changed, and imports reach a link as the file it points to",
    });
  });

  test("lints the whole tree when a module is deleted", async () => {
    const scope = await scopeAfter(TREE, (tree) => Bun.file(`${tree}/src/other.ts`).delete());

    expect(scope).toEqual({ kind: "whole", why: "src/other.ts was deleted or renamed" });
  });

  test("lints the whole tree when a module is renamed, naming the path it left", async () => {
    const scope = await scopeAfter(TREE, (tree) => setUpGit(tree, "mv", "src/other.ts", "src/moved.ts"));

    expect(scope).toEqual({ kind: "whole", why: "src/other.ts was deleted or renamed" });
  });
});
