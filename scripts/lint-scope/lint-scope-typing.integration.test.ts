import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { setUp, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { commitOnMain, scopeAfter, scopeWith, TREE, unordered } from "./_lint-scope-tree.ts";
import { biomeScope } from "./lint-scope.ts";

/**
 * When the check has Biome lint the whole tree for a change to how a file types files that never import it,
 * and when only what the change reaches, read from real files and a real git repository written under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Why a file with no import or export lints the whole tree. */
const MAY_BE_GLOBAL = "has no import or export, so its declarations may be global";

describe("biomeScope, on a change that types files that never import it", () => {
  test("lints the whole tree for a global augmentation", async () => {
    const scope = await scopeWith(
      "src/globals.ts",
      "declare global {\n  const seat: string;\n}\nexport {};\n",
    );

    expect(scope).toEqual({ kind: "whole", why: "src/globals.ts holds an ambient declaration" });
  });

  test("lints the whole tree for an ambient module below an import", async () => {
    const scope = await scopeWith(
      "src/globals.ts",
      'import "./other.ts";\n\ndeclare module "x" {\n  export const a: number;\n}\n',
    );

    expect(scope).toEqual({ kind: "whole", why: "src/globals.ts holds an ambient declaration" });
  });

  test("lints the whole tree for an ambient declaration after other code on its line", async () => {
    const scope = await scopeWith("src/globals.ts", "export {}; declare global { const seat: string }\n");

    expect(scope).toEqual({ kind: "whole", why: "src/globals.ts holds an ambient declaration" });
  });

  test("lints the whole tree for an ambient module after a comment on its line", async () => {
    const scope = await scopeWith(
      "src/globals.ts",
      'import "./other.ts";\n/** augments */ declare module "bun" {}\n',
    );

    expect(scope).toEqual({ kind: "whole", why: "src/globals.ts holds an ambient declaration" });
  });

  test("lints the whole tree for a declaration file of any module kind", async () => {
    const scope = await scopeWith("src/env.d.mts", "export {};\n");

    expect(scope).toEqual({ kind: "whole", why: "src/env.d.mts is a declaration file" });
  });

  test("lints the whole tree for a script, whose namespace is global", async () => {
    const scope = await scopeWith("src/names.ts", "declare namespace Seat {\n  const name: string;\n}\n");

    expect(scope).toEqual({ kind: "whole", why: `src/names.ts ${MAY_BE_GLOBAL}` });
  });
});

describe("biomeScope, on other ways a change types files that never import it", () => {
  test("lints the whole tree for a declaration file of another extension, which TypeScript reads as a script", async () => {
    const scope = await scopeWith("src/styles.d.css.ts", "declare const seat: string;\n");

    expect(scope).toEqual({ kind: "whole", why: "src/styles.d.css.ts is a declaration file" });
  });

  test("lints the whole tree for a reference directive", async () => {
    const scope = await scopeWith("src/refs.ts", '/// <reference types="bun" />\nexport {};\n');

    expect(scope).toEqual({ kind: "whole", why: "src/refs.ts holds a reference directive" });
  });

  test("lints the whole tree for a reference directive whose tag is not in lower case", async () => {
    const scope = await scopeWith("src/refs.mts", '/// <Reference types="bun" />\nexport {};\n');

    expect(scope).toEqual({ kind: "whole", why: "src/refs.mts holds a reference directive" });
  });

  test("lints the whole tree when a changed file was a symbolic link on main", async () => {
    const scope = await withTree(TREE, async (tree) => {
      await setUp(["ln", "-s", "other.ts", `${tree}/src/link.ts`], { cwd: tree });
      await commitOnMain(tree);
      await Bun.file(`${tree}/src/link.ts`).delete();
      await Bun.write(`${tree}/src/link.ts`, "export const link = 1;\n");
      return unordered(await biomeScope(tree));
    });

    expect(scope).toEqual({ kind: "whole", why: "src/link.ts was a symbolic link on main" });
  });

  test("lints the whole tree when a change takes away a global declaration main had", async () => {
    const files = { ...TREE, "src/globals.ts": "declare global {\n  const seat: string;\n}\nexport {};\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/globals.ts`, "export const seat = 1;\n"),
    );

    expect(scope).toEqual({ kind: "whole", why: "src/globals.ts holds an ambient declaration on main" });
  });
});

describe("biomeScope, on a file with no import or export", () => {
  test("lints the whole tree for one that declares anything, even under a config that forces modules", async () => {
    const files = {
      ...TREE,
      "tsconfig.base.json": '{ "compilerOptions": { "moduleDetection": "force" } }\n',
      "src/tsconfig.json": '{\n  // the workspace\n  "extends": "../tsconfig.base"\n}\n',
    };
    const scope = await scopeAfter(files, (tree) => Bun.write(`${tree}/src/names.ts`, "const seat = 1;\n"));

    expect(scope).toEqual({ kind: "whole", why: `src/names.ts ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a .mts file, which a config may still read as a script", async () => {
    const scope = await scopeWith("src/tool.mts", "declare const tool: number;\n");

    expect(scope).toEqual({ kind: "whole", why: `src/tool.mts ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JavaScript file", async () => {
    const scope = await scopeWith("src/tool.js", "var tool = 1;\n");

    expect(scope).toEqual({ kind: "whole", why: `src/tool.js ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a var in a block, which reaches the script's top", async () => {
    const scope = await scopeWith("src/block.ts", "if (Date.now() > 0) {\n  var seat = 1;\n}\n");

    expect(scope).toEqual({ kind: "whole", why: `src/block.ts ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JavaScript file whose top assigns to this, which declares a global", async () => {
    const scope = await scopeWith("src/tool.js", "this.seat = 1;\n");

    expect(scope).toEqual({ kind: "whole", why: `src/tool.js ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JSX file with no import or export, which is JavaScript", async () => {
    const scope = await scopeWith("src/legacy.jsx", "var seat = 1;\n");

    expect(scope).toEqual({ kind: "whole", why: `src/legacy.jsx ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JavaScript file that holds only a JSDoc type, which TypeScript makes global", async () => {
    const scope = await scopeWith("src/types.js", "/** @typedef {string} Seat */\n");

    expect(scope).toEqual({ kind: "whole", why: `src/types.js ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JavaScript file that assigns to module.exports, as for any JavaScript", async () => {
    const scope = await scopeWith("src/tool.cjs", "const seat = 1;\nmodule.exports = { seat };\n");

    expect(scope).toEqual({ kind: "whole", why: `src/tool.cjs ${MAY_BE_GLOBAL}` });
  });

  test("lints the whole tree for a JavaScript file that calls require, as for any JavaScript", async () => {
    const scope = await scopeWith("src/tool.js", 'var seat = require("./seat.json");\n');

    expect(scope).toEqual({ kind: "whole", why: `src/tool.js ${MAY_BE_GLOBAL}` });
  });
});

describe("biomeScope, on a file with no import or export that declares nothing", () => {
  test("lints only the changed file for a TypeScript file that only runs code, which declares nothing", async () => {
    const scope = await scopeWith("src/run.ts", '"use strict";\nconsole.log("seat");\n');

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/run.ts"]) });
  });
});

describe("biomeScope, on a changed file's name", () => {
  test("names a changed file by the name it has when the name holds a quote", async () => {
    const files = { ...TREE, 'src/a"b.ts': "export const ab = 1;\n" };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/a"b.ts`, "declare global {\n  const seat: string;\n}\nexport {};\n"),
    );

    expect(scope).toEqual({ kind: "whole", why: 'src/a"b.ts holds an ambient declaration' });
  });
});

describe("biomeScope, on a change that types only its importers", () => {
  test("lints only the changed file for a namespace a module keeps", async () => {
    const scope = await scopeWith(
      "src/names.ts",
      "export declare namespace Seat {\n  const name: string;\n}\n",
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/names.ts"]) });
  });

  test("lints only the changed file for an empty one", async () => {
    const scope = await scopeWith("src/empty.ts", "// nothing yet\n");

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/empty.ts"]) });
  });

  test("lints only what a change reaches when a string holds the words of an ambient declaration", async () => {
    const scope = await scopeAfter(TREE, (tree) =>
      Bun.write(`${tree}/src/other.ts`, 'export const other = "declare global {";\n'),
    );

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/other.ts", "src/again.ts"]) });
  });

  test("lints only the changed file when a template string holds the words on a line of their own", async () => {
    const scope = await scopeWith("src/fixture.ts", "export const fixture = `\ndeclare global {\n`;\n");

    expect(scope).toEqual({ kind: "paths", changed: 1, paths: new Set(["src/fixture.ts"]) });
  });
});

describe("biomeScope, on an unchanged file the change reaches that types files that never import it", () => {
  test("lints the whole tree when the change reaches a declaration file that types a global with it", async () => {
    const files = {
      ...TREE,
      "src/globals.d.ts": 'declare var seat: import("./shape.ts").Shape;\n',
      "src/user.ts": "export const used = seat;\n",
    };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/shape.ts`, "export type Shape = Promise<string>;\n"),
    );

    expect(scope).toEqual({
      kind: "whole",
      why: "src/globals.d.ts, which the change reaches, is a declaration file",
    });
  });

  test("lints the whole tree when the change reaches a module whose global augmentation is built from it", async () => {
    const files = {
      ...TREE,
      "src/global-seat.ts":
        'import type { Shape } from "./shape.ts";\ndeclare global {\n  var seat: Shape;\n}\nexport {};\n',
      "src/user.ts": "export const used = seat;\n",
    };
    const scope = await scopeAfter(files, (tree) =>
      Bun.write(`${tree}/src/shape.ts`, "export type Shape = Promise<string>;\n"),
    );

    expect(scope).toEqual({
      kind: "whole",
      why: "src/global-seat.ts, which the change reaches, holds an ambient declaration",
    });
  });
});
