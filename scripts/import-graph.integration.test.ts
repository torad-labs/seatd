import { expect, setDefaultTimeout, test } from "bun:test";
import { withTree } from "./_temp-tree.ts";
import { reachedBy } from "./import-graph.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/** Which importers a change reaches, however each writes its import, read from real files written under /tmp. */

setDefaultTimeout(TEST_TIMEOUT_MS);

test("a change is followed through static and literal dynamic imports, not computed paths or import-like text", async () => {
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
  const reached = await withTree(files, (tree) =>
    reachedBy(tree, { sources: Object.keys(files), changed: ["shape.ts", "o'neil.ts"] }),
  );

  expect(new Set(reached)).toEqual(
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

test("a trailing slash and a type-only cycle do not change which importers a change reaches", async () => {
  // shape <- make <- caller <- shape; neither other nor its re-export belongs to the cycle.
  const files = {
    "src/shape.ts": 'import "./caller.ts";\nexport type Shape = "round";\n',
    "src/make.ts":
      'import type { Shape } from "./shape.ts";\nexport function make(): Shape {\n  return "round";\n}\n',
    "src/caller.ts": 'import { make } from "./make.ts";\nexport const made = make();\n',
    "src/other.ts": "export const other = 1;\n",
    "src/again.ts": 'export { other } from "./other.ts";\n',
  };
  const reached = await withTree(files, (tree) =>
    reachedBy(`${tree}/`, { sources: Object.keys(files), changed: ["src/shape.ts"] }),
  );

  expect(new Set(reached)).toEqual(new Set(["src/caller.ts", "src/make.ts", "src/shape.ts"]));
});
