// The command-ownership tests play orderings of real sessions, hooks and commands, and take about a third of a CI run's
// test time (December 2026). A pull request that changes nothing they reach leaves them out. A push leaves nothing out.
// CI's scope job asks once, and gives every test shard the answer, so all of them cut the same files:
//
//   git diff --name-only -z --no-renames origin/main...HEAD | bun --no-install scripts/ci-ownership-tests.ts
//
// An import that does not resolve is no edge of the graph, so it needs the installed workspace links.

import { lintScope } from "./lint-scope/lint-scope.ts";
import { treeTexts } from "./lint-scope/tree-texts.ts";

/** The files, as the one pattern `bun test --path-ignore-patterns` takes. */
const OWNERSHIP_TESTS = "apps/pipe/src/acp/{acp-ownership-*,acp-carried-matrix.*}.test.ts";
/** The program their scenes start as the launch hook, by its path, so no import names it. */
const LAUNCHER = "apps/pipe/src/main.ts";
const SOURCES = "{apps,packages}/*/src/**/*.ts";
/** What decides how every test runs, which no import names either. */
const SETTINGS =
  /(?:^|\/)(?:bun\.lock|bunfig\.toml|package\.json|tsconfig[\w.]*\.json|\.tool-versions|ci\.yml)$/u;

/** Whether a change to the `changed` paths of the tree at `root` can reach the ownership tests. */
async function reachesOwnershipTests(root: string, changed: readonly string[]): Promise<boolean> {
  if (changed.some((path) => SETTINGS.test(path))) {
    return true;
  }
  const sources = await Array.fromAsync(new Bun.Glob(SOURCES).scan({ cwd: root }));
  const reached = await lintScope(treeTexts(root), { sources, changed });
  const tests = new Bun.Glob(OWNERSHIP_TESTS);
  return reached.some((path) => path === LAUNCHER || tests.match(path));
}

if (Bun.main === import.meta.path) {
  const root = Bun.fileURLToPath(new URL("..", import.meta.url));
  const changed = (await Bun.stdin.text()).split("\0").filter((path) => path !== "");
  let leftOut = OWNERSHIP_TESTS;
  if (await reachesOwnershipTests(root, changed)) {
    leftOut = "";
  }
  console.log(`left-out=${leftOut}`);
}

export { reachesOwnershipTests };
