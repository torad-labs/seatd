import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { lintScope } from "./lint-scope.ts";
import { treeTexts } from "./tree-texts.ts";

/** Which importers the lint scope finds, however each writes its import, read from real files written under /tmp. */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** A file the importers in the tests below import. */
const SHAPE_FILE: Readonly<Record<string, string>> = { "shape.ts": "export const shape = 1;\n" };

describe("lintScope, on how an import is written", () => {
  test("adds an importer that writes a comment before the path, or before an import's parenthesis", async () => {
    const files = {
      ...SHAPE_FILE,
      "lazy.ts": 'export const load = () => import(/* lazy */ "./shape.ts");\n',
      "noted.ts": 'export { shape } from // the shape\n  "./shape.ts";\n',
      "spaced.ts": 'export const load = () => import /* lazy */ ("./shape.ts");\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["lazy.ts", "noted.ts", "spaced.ts", "shape.ts"]));
  });

  test("adds an importer that writes the path in backquotes, and none whose path is built at run time", async () => {
    const files = {
      ...SHAPE_FILE,
      "plain.ts": "export const load = () => import(`./shape.ts`);\n",
      "built.ts": `const name = "shape";\nexport const load = () => import(\`./\${name}.ts\`);\n`,
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["plain.ts", "shape.ts"]));
  });
});

describe("lintScope, on the imports only a syntax tree tells", () => {
  test("adds an importer that re-exports it under a name, and one that augments it", async () => {
    const files = {
      ...SHAPE_FILE,
      "named.ts": 'export * as shapes from "./shape.ts";\n',
      "augmenting.ts": 'export {};\ndeclare module "./shape.ts" {\n  export const side: number;\n}\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["named.ts", "augmenting.ts", "shape.ts"]));
  });

  test("adds an importer of a path that holds the other quote", async () => {
    const files = {
      "o'neil.ts": "export const name = 1;\n",
      "fan.ts": 'import { name } from "./o\'neil.ts";\nexport const fan = name;\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["o'neil.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["fan.ts", "o'neil.ts"]));
  });

  test("leaves out a file whose string or comment only reads as an import", async () => {
    const files = {
      ...SHAPE_FILE,
      "quoted.ts": 'export const text = \'import { shape } from "./shape.ts"\';\n// import("./shape.ts")\n',
    };
    const scope = await withTree(files, (tree) =>
      lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["shape.ts"] }),
    );

    expect(new Set(scope)).toEqual(new Set(["shape.ts"]));
  });
});
