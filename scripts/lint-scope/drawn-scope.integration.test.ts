import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { linkedPrograms, linkNodeModules, RUNNING_BUN_ENV, runToEnd, withTree } from "../_temp-tree.ts";
import { type Environment, withVariable } from "../environment.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { commitOnMain } from "./_lint-scope-tree.ts";
import { type DrawnScope, drawnScope } from "./drawn-scope.ts";

/**
 * The lint scope as the check reads it: the real biome-scope.ts, run by Bun in a process of its own, in a git
 * repository written under /tmp that holds a copy of these scripts.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** A time no scope can keep, the clock being the edge: Bun takes longer than this to start, let alone load TypeScript. */
const TOO_SHORT_MS = 1;

/** What the scope says when no git can run. */
const NO_GIT = "git could not run, or could not list the variables that point it elsewhere";

/** What the scope says when Bun, kept from installing, finds no TypeScript. */
const NO_TYPESCRIPT = /^the lint scope exited 1: .*Cannot find package 'typescript'/su;

const LINT_SCOPE = Bun.fileURLToPath(new URL(".", import.meta.url));
const SCRIPTS = Bun.fileURLToPath(new URL("..", import.meta.url));
const SHARED_SCRIPTS: readonly string[] = ["bun-pin.ts", "environment.ts", "program-run.ts"];

/** The lint-scope scripts and the shared script helpers they import, by the paths they have in a tree. */
async function scriptCopies(): Promise<Record<string, string>> {
  const names = await Array.fromAsync(new Bun.Glob("*.ts").scan({ cwd: LINT_SCOPE }));
  const scopeScripts = names.filter((name) => !(name.startsWith("_") || name.endsWith(".test.ts")));
  const [scopeTexts, sharedTexts] = await Promise.all([
    Promise.all(scopeScripts.map((name) => Bun.file(`${LINT_SCOPE}${name}`).text())),
    Promise.all(SHARED_SCRIPTS.map((name) => Bun.file(`${SCRIPTS}${name}`).text())),
  ]);
  return Object.fromEntries([
    ...scopeScripts.map((name, index) => [`scripts/lint-scope/${name}`, scopeTexts[index] ?? ""] as const),
    ...SHARED_SCRIPTS.map((name, index) => [`scripts/${name}`, sharedTexts[index] ?? ""] as const),
  ]);
}

/** A tree holding these scripts, a module and its importer, and a node_modules link to this checkout's. */
async function changingTree(): Promise<Record<string, string>> {
  return {
    ...(await scriptCopies()),
    ".gitignore": "node_modules\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
  };
}

/** Commits `tree` on main, links this checkout's node_modules into it, and changes the module its importer reads. */
async function changeTheModule(tree: string): Promise<void> {
  await commitOnMain(tree);
  await linkNodeModules(tree);
  await Bun.write(`${tree}/src/a.ts`, "export const a = 2;\n");
}

/** A drawn scope with its paths in order: the order Biome gets them in is no behavior. */
function inOrder(scope: DrawnScope): DrawnScope {
  if (scope.kind !== "paths") {
    return scope;
  }
  return { ...scope, paths: scope.paths.toSorted() };
}

/**
 * This process's environment, with the Bun running the tests first on PATH, and each of `added` set in it. The scope
 * itself runs the Bun that runs drawnScope, as in a real check; its git and its tools come from this PATH.
 */
function envWith(added: readonly (readonly [string, string])[] = []): Environment {
  return added.reduce<Environment>((env, variable) => withVariable(env, variable), RUNNING_BUN_ENV);
}

/**
 * What drawnScope gives when called as the check calls it, with no options, in a Bun process of its own whose
 * environment is this one's with the Bun running the tests first on PATH: the default environment is the one read.
 */
async function drawnByDefault(tree: string): Promise<DrawnScope> {
  const program =
    'import { drawnScope } from "./scripts/lint-scope/drawn-scope.ts";\nconsole.log(JSON.stringify(await drawnScope(process.cwd())));';
  const run = await runToEnd(["bun", "-e", program], { cwd: tree });
  if (run.exit !== 0) {
    throw new Error(`drawnScope's process exited ${run.exit}: ${run.stderr}`);
  }
  return JSON.parse(run.stdout);
}

describe("drawnScope, on what biome-scope.ts prints", () => {
  test("reads the files a change reaches, drawn with the TypeScript in the tree's node_modules", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      return drawnByDefault(tree);
    });

    expect(inOrder(scope)).toEqual({ kind: "paths", changed: 1, paths: ["src/a.ts", "src/b.ts"] });
  });
});

describe("drawnScope, on the environment its git runs in", () => {
  test("reads the tree at its root when the environment points git at another repository, as a hook's does", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      return drawnScope(tree, {
        env: envWith([
          ["GIT_DIR", "/nonexistent"],
          ["GIT_WORK_TREE", "/nonexistent"],
          ["GIT_INDEX_FILE", "/nonexistent"],
        ]),
      });
    });

    expect(inOrder(scope)).toEqual({ kind: "paths", changed: 1, paths: ["src/a.ts", "src/b.ts"] });
  });

  test("reads the config the environment gives git, which git keeps for a submodule's git too", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      // A file only the config git is given leaves out, through the variables `git -c` and `--config-env` set.
      await Bun.write(`${tree}/src/scratch.ts`, "export const scratch = 1;\n");
      await Bun.write(`${tree}/.git/excluded`, "src/scratch.ts\n");
      return drawnScope(tree, {
        env: envWith([
          ["GIT_CONFIG_COUNT", "1"],
          ["GIT_CONFIG_KEY_0", "core.excludesFile"],
          ["GIT_CONFIG_VALUE_0", `${tree}/.git/excluded`],
        ]),
      });
    });

    expect(inOrder(scope)).toEqual({ kind: "paths", changed: 1, paths: ["src/a.ts", "src/b.ts"] });
  });

  test("lints the whole tree, saying why, rather than fail, when no git can run", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      // PATH holds the Bun running this test, linked alone, and what makes and removes the scratch folder, so the
      // scope starts and its git does not.
      return drawnScope(tree, {
        env: envWith([["PATH", await linkedPrograms(`${tree}/.git/only-programs`, ["bun", "mkdir", "rm"])]]),
      });
    });

    expect(scope).toEqual({ kind: "whole", why: NO_GIT });
  });
});

describe("drawnScope, on a scope that cannot be drawn", () => {
  test("lints the whole tree, which holds every path the scope would, rather than wait, past the scope's time", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      return drawnScope(tree, { timeoutMs: TOO_SHORT_MS, env: envWith() });
    });

    expect(scope).toEqual({ kind: "whole", why: `the lint scope did not finish within ${TOO_SHORT_MS} ms` });
  });

  test("lints the whole tree, saying why, when its scratch folder cannot be made", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      // A folder under a file, which no mkdir can make.
      return drawnScope(tree, { scratchIn: `${tree}/src/a.ts`, env: envWith() });
    });

    expect(scope).toEqual({
      kind: "whole",
      why: expect.stringContaining("the lint scope's scratch folder could not be made: "),
    });
  });

  test("lints the whole tree, saying why, rather than throw out of the check, when no mkdir can start", async () => {
    const scope = await withTree(await changingTree(), async (tree) => {
      await changeTheModule(tree);
      // PATH holds no program, so neither mkdir nor rm can start, where Bun throws.
      return drawnScope(tree, {
        env: envWith([["PATH", await linkedPrograms(`${tree}/.git/only-programs`, [])]]),
      });
    });

    expect(scope).toEqual({
      kind: "whole",
      why: expect.stringContaining("the lint scope's scratch folder could not be made: "),
    });
  });

  test("says why, rather than have Bun install a TypeScript bun.lock does not pin, in a tree with no node_modules", async () => {
    const scope = await withTree(await scriptCopies(), (tree) => {
      // The case needs a tree from which no TypeScript resolves, as a node_modules above /tmp would give one.
      expect(() => Bun.resolveSync("typescript", tree)).toThrow();
      return drawnScope(tree, { env: envWith() });
    });

    expect(scope).toEqual({ kind: "undrawn", why: expect.stringMatching(NO_TYPESCRIPT) });
  });
});
