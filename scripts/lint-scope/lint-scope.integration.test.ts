import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "../../packages/host/src/_platform-tests.ts";
import { setUp, setUpGit, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { commitOnMain, scopeAfter, TREE, unordered } from "./_lint-scope-tree.ts";
import { biomeScope, lintScope } from "./lint-scope.ts";
import { treeTexts } from "./tree-texts.ts";

/**
 * Which files the check has Biome lint for a change, read from real files and a real git repository written
 * under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

describe("lintScope", () => {
  test("a trailing slash and a type-only cycle do not change which importers lint reaches", async () => {
    // shape <- make <- caller <- shape; neither other nor its re-export belongs to the cycle.
    const files = {
      ...TREE,
      "src/shape.ts": 'import "./caller.ts";\nexport type Shape = "round";\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(`${tree}/`), { sources: Object.keys(files), changed: ["src/shape.ts"] }),
    );

    expect(scope.toSorted((a, b) => a.localeCompare(b))).toEqual([
      "src/caller.ts",
      "src/make.ts",
      "src/shape.ts",
    ]);
  });
});

describe("biomeScope, on names git would print quoted", () => {
  test("preserves line feeds and Unicode in both tracked and untracked paths", async () => {
    // Git lists untracked names separately. A decoder must not drop a BOM on its first name.
    const tracked = "src/a\nb\u00E9.ts";
    const added = "\uFEFFcaf\u00E9\nnew.ts";
    const files = { ...TREE, [tracked]: "export const ab = 1;\n" };
    const scope = await scopeAfter(files, async (tree) => {
      await Bun.write(`${tree}/${tracked}`, "export const ab = 2;\n");
      await Bun.write(`${tree}/${added}`, "export const seat = 1;\n");
    });

    expect(scope).toEqual({ kind: "paths", changed: 2, paths: new Set([tracked, added]) });
  });
});

describe("biomeScope, on the whole tree", () => {
  test("a clean tree still requires a full check after adding a non-file link", async () => {
    await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      expect(await biomeScope(tree)).toEqual({
        kind: "whole",
        why: "nothing changed against main, and main's own state is never taken as linted",
      });
      await setUp(["ln", "-s", ".", `${tree}/src/linked.ts`], { cwd: tree });
      expect(await biomeScope(tree)).toEqual({
        kind: "whole",
        why: "no path that changed against main holds a regular file, and main's own state is never taken as linted",
      });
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
  test("each change to a shared config or lockfile widens the same local edit to the whole tree", async () => {
    const configs = {
      "src/biome.jsonc": '{ "root": false }\n',
      ".biome.jsonc": '{ "formatter": { "lineWidth": 80 } }\n',
      "src/tsconfig.json": '{ "strict": true }\n',
      "bun.lock": '{ "lockfileVersion": 1 }\n',
    };
    const original = "{}\n";
    const files = Object.fromEntries(Object.keys(configs).map((path) => [path, original]));
    await withTree({ ...TREE, ...files }, async (tree) => {
      await commitOnMain(tree);
      await Bun.write(`${tree}/src/other.ts`, "export const other = 2;\n");
      for (const [path, changed] of Object.entries(configs)) {
        const file = Bun.file(`${tree}/${path}`);
        await Bun.write(file, changed);
        expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `${path} changed` });
        await Bun.write(file, original);
      }
      expect((await biomeScope(tree)).kind).toBe("paths");
    });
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

  test("lints the whole tree when a module is renamed, naming the path it left", async () => {
    const scope = await scopeAfter(TREE, (tree) => setUpGit(tree, "mv", "src/other.ts", "src/moved.ts"));

    expect(scope).toEqual({ kind: "whole", why: "src/other.ts was deleted or renamed" });
  });
});
