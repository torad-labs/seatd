import { expect, setDefaultTimeout, test } from "bun:test";
import { withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { lintScope } from "./lint-scope.ts";
import { treeTexts } from "./tree-texts.ts";

/** Which importers the lint scope finds, however each writes its import, read from real files written under /tmp. */

setDefaultTimeout(TEST_TIMEOUT_MS);

test("lint follows static and literal dynamic imports, not computed paths or import-like text", async () => {
  const files = {
    "shape.ts": "export const shape = 1;\n",
    "lazy.ts": 'export const load = () => import(/* lazy */ "./shape.ts");\n',
    "noted.ts": 'export { shape } from // the shape\n  "./shape.ts";\n',
    "spaced.ts": 'export const load = () => import /* lazy */ ("./shape.ts");\n',
    "plain.ts": "export const load = () => import(`./shape.ts`);\n",
    "built.ts": `const name = "shape";\nexport const load = () => import(\`./\${name}.ts\`);\n`,
    "named.ts": 'export * as shapes from "./shape.ts";\n',
    "augmenting.ts": 'export {};\ndeclare module "./shape.ts" {\n  export const side: number;\n}\n',
    "o'neil.ts": "export const name = 1;\n",
    "fan.ts": 'import { name } from "./o\'neil.ts";\nexport const fan = name;\n',
    "quoted.ts": 'export const text = \'import { shape } from "./shape.ts"\';\n// import("./shape.ts")\n',
  };
  const scope = await withTree(files, (tree) =>
    lintScope(treeTexts(tree), { sources: Object.keys(files), changed: ["shape.ts", "o'neil.ts"] }),
  );

  expect(new Set(scope)).toEqual(
    new Set([
      "shape.ts",
      "lazy.ts",
      "noted.ts",
      "spaced.ts",
      "plain.ts",
      "named.ts",
      "augmenting.ts",
      "o'neil.ts",
      "fan.ts",
    ]),
  );
});
