// What the integration tests of the lint scope share: a tree written under /tmp, committed on main in a real
// git repository, and the scope biomeScope draws for a change to it.
import { setUpGit, withTree } from "../_temp-tree.ts";
import { type BiomeScope, biomeScope } from "./lint-scope.ts";

/** A scope with its paths as a set: the order Biome gets them in is no behavior. */
type UnorderedScope =
  | { readonly kind: "whole"; readonly why: string }
  | { readonly kind: "paths"; readonly changed: number; readonly paths: ReadonlySet<string> };

/** A shape, a module that takes it as a type, a caller of that module, and two files that reach none of them. */
export const TREE: Readonly<Record<string, string>> = {
  "src/shape.ts": 'export type Shape = "round";\n',
  "src/make.ts":
    'import type { Shape } from "./shape.ts";\nexport function make(): Shape {\n  return "round";\n}\n',
  "src/caller.ts": 'import { make } from "./make.ts";\nexport const made = make();\n',
  "src/other.ts": "export const other = 1;\n",
  "src/again.ts": 'export { other } from "./other.ts";\n',
};

export function unordered(scope: BiomeScope): UnorderedScope {
  if (scope.kind === "whole") {
    return scope;
  }
  return { ...scope, paths: new Set(scope.paths) };
}

/** Makes `tree` a new git repository whose main holds every file in it. */
export async function commitOnMain(tree: string): Promise<void> {
  await setUpGit(tree, "init", "-q", "-b", "main");
  await setUpGit(tree, "add", "-A");
  await setUpGit(tree, "commit", "-q", "-m", "main");
}

/** Commits `files` on main in a new repository, applies `change` to the working tree, and asks for the scope. */
export function scopeAfter(
  files: Readonly<Record<string, string>>,
  change: (tree: string) => Promise<unknown>,
): Promise<UnorderedScope> {
  return withTree(files, async (tree) => {
    await commitOnMain(tree);
    await change(tree);
    return unordered(await biomeScope(tree));
  });
}

/** What biomeScope makes of `text` written at `path`, a new file that nothing imports. */
export function scopeWith(path: string, text: string): Promise<UnorderedScope> {
  return scopeAfter(TREE, (tree) => Bun.write(`${tree}/${path}`, text));
}
