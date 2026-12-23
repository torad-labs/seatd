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
  test("a quoted path identifies the ambient declaration now and the one removed from main", async () => {
    const path = 'src/a"b.ts';
    const files = { ...TREE, [path]: "declare global {\n  const seat: string;\n}\nexport {};\n" };
    await withTree(files, async (tree) => {
      await commitOnMain(tree);
      await Bun.write(`${tree}/${path}`, 'import "./other.ts";\n/** augments */ declare module "bun" {}\n');
      expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `${path} holds an ambient declaration` });
      await Bun.write(`${tree}/${path}`, "export {}; declare global { const seat: string }\n");
      expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `${path} holds an ambient declaration` });
      await Bun.write(`${tree}/${path}`, "export const seat = 1;\n");
      expect(await biomeScope(tree)).toEqual({
        kind: "whole",
        why: `${path} holds an ambient declaration on main`,
      });
    });
  });

  test("declaration filenames widen the scope for module and non-code extensions alike", async () => {
    await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      for (const path of ["src/env.d.mts", "src/styles.d.css.ts"]) {
        const file = Bun.file(`${tree}/${path}`);
        await Bun.write(file, "export declare const seat: string;\n");
        expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `${path} is a declaration file` });
        await file.delete();
      }
    });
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
});

describe("biomeScope, on a file with no import or export", () => {
  test("a top-level declaration or var inside a block widens the check even under forced modules", async () => {
    const files = {
      ...TREE,
      "tsconfig.base.json": '{ "compilerOptions": { "moduleDetection": "force" } }\n',
      "src/tsconfig.json": '{\n  // the workspace\n  "extends": "../tsconfig.base"\n}\n',
    };
    await withTree(files, async (tree) => {
      await commitOnMain(tree);
      const names = `${tree}/src/names.ts`;
      await Bun.write(names, "const seat = 1;\n");
      expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `src/names.ts ${MAY_BE_GLOBAL}` });
      await Bun.write(names, "if (Date.now() > 0) {\n  var seat = 1;\n}\n");
      expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `src/names.ts ${MAY_BE_GLOBAL}` });
    });
  });

  test("each global script widens a local edit, and removing it restores the importer set", async () => {
    const scripts = {
      "src/tool.mts": "declare const tool: number;\n",
      "src/legacy.jsx": "this.seat = 1;\n",
      "src/types.js": "/** @typedef {string} Seat */\n",
      "src/tool.cjs": "const seat = 1;\nmodule.exports = { seat };\n",
    };
    await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      await Bun.write(`${tree}/src/other.ts`, "export const other = 2;\n");
      for (const [path, source] of Object.entries(scripts)) {
        const file = Bun.file(`${tree}/${path}`);
        await Bun.write(file, source);
        expect(await biomeScope(tree)).toEqual({ kind: "whole", why: `${path} ${MAY_BE_GLOBAL}` });
        await file.delete();
      }
      expect(unordered(await biomeScope(tree))).toEqual({
        kind: "paths",
        changed: 1,
        paths: new Set(["src/other.ts", "src/again.ts"]),
      });
    });
  });
});

describe("biomeScope, on a change that types only its importers", () => {
  test("local declarations, scripts without globals and quoted declarations stay scoped to their importers", async () => {
    const edits = {
      "src/run.ts": '"use strict";\nconsole.log("seat");\n',
      "src/names.ts": "export declare namespace Seat {\n  const name: string;\n}\n",
      "src/empty.ts": "// nothing yet\n",
      "src/other.ts": 'export const other = "declare global {";\n',
      "src/fixture.ts": "export const fixture = `\ndeclare global {\n`;\n",
    };
    const scope = await scopeAfter(TREE, (tree) =>
      Promise.all(Object.entries(edits).map(([path, text]) => Bun.write(`${tree}/${path}`, text))),
    );
    const changed = Object.keys(edits);
    expect(scope).toEqual({
      kind: "paths",
      changed: changed.length,
      paths: new Set([...changed, "src/again.ts"]),
    });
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
