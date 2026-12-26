// The one check a change gets on the machine it is written on: `bun run check:changed`, once, when the code is
// written. It lints and tests the files that changed and nothing else, so two changed files cost two files. What
// imports them is left to the type check, which reads the whole program but works again only on what the change
// reaches. The whole suite is the pull request's CI, never run here.
//
//   bun run check:changed                 what differs from main, committed or not
//   bun run check:changed <path> ...      these files alone, as on a branch that carries other work too

import { isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT } from "./bun-pin.ts";
import { withFolderFirstOnPath } from "./environment.ts";
import { BIOME_FLAGS } from "./lint-scope/biome-run.ts";
import { mainBase } from "./lint-scope/main-changes.ts";
import { folderOf, type RootGit, rootGit } from "./lint-scope/tree-texts.ts";
import { toolCommand } from "./tool-command.ts";

const SOURCE = /^(?:apps|packages|scripts)\/.+\.ts$/u;
const TEST = /\.test\.ts$/u;
const TEST_SUFFIXES = [".test.ts", ".integration.test.ts", ".e2e.test.ts"];
/** Every bun a command starts is the one running this check. */
const ENV = withFolderFirstOnPath(Bun.env, folderOf(RUNNING_BUN));
const INSTALL = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];

/** The paths one git listing names. */
function listed(git: RootGit, args: readonly string[]): string[] {
  const run = git.run(args);
  if (!run.hasSucceeded) {
    throw new Error(`git ${args.join(" ")}: ${run.said}`);
  }
  return new TextDecoder()
    .decode(run.out)
    .split("\0")
    .filter((path) => path !== "");
}

/** Every path that differs from where the tree at `root` left main: committed, staged, edited, deleted or new. */
export function changedFiles(root: string): string[] {
  const git = rootGit(root);
  const base = git && mainBase(git);
  if (git === undefined || base === undefined) {
    throw new Error("check:changed: git finds no main to compare with, so name the files to check");
  }
  return [
    ...listed(git, ["diff", "--name-only", "-z", "--no-renames", base, "--"]),
    ...listed(git, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ];
}

/** The tests of `changed`: each changed test file, and the test files named after each changed source. */
export async function testsOf(root: string, changed: readonly string[]): Promise<string[]> {
  const named = changed
    .filter((path) => SOURCE.test(path))
    .flatMap((path) => {
      if (TEST.test(path)) {
        return [path];
      }
      return TEST_SUFFIXES.map((suffix) => path.replace(/\.ts$/u, suffix));
    });
  return await existing(root, [...new Set(named)]);
}

async function existing(root: string, paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map((path) => Bun.file(`${root}/${path}`).exists()));
  return paths.filter((_, index) => found[index]);
}

/** The lint and type commands for `changed`, which run side by side. */
export async function staticCommands(
  root: string,
  changed: readonly string[],
): Promise<readonly (readonly string[])[]> {
  const held = await existing(root, changed);
  const sources = held.filter((path) => SOURCE.test(path));
  const commands: (readonly string[])[] = [];
  if (held.length > 0) {
    commands.push(toolCommand("biome", ...BIOME_FLAGS, "--", ...held));
  }
  if (sources.length > 0) {
    commands.push(
      toolCommand("ast-grep", "scan", ...sources),
      toolCommand("depcruise", "--config", ".dependency-cruiser.mjs", ...sources),
    );
  }
  if (changed.some((path) => SOURCE.test(path))) {
    commands.push(toolCommand("tsc", "--noEmit", "-p", "tsconfig.json"));
  }
  if (changed.some((path) => SOURCE.test(path) && path.startsWith("packages/"))) {
    commands.push(toolCommand("tsc", "--noEmit", "-p", "packages/tsconfig.json"));
  }
  return commands;
}

/** Runs one command, prints what it said when it failed, and answers whether it passed. */
async function hasPassed(root: string, command: readonly string[]): Promise<boolean> {
  const run = Bun.spawn([...command], { cwd: root, env: ENV, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (exit !== 0) {
    console.error(`${out}${err}`);
  }
  return exit === 0;
}

async function main(root: string, named: readonly string[]): Promise<void> {
  let changed = named;
  if (named.length === 0) {
    changed = changedFiles(root);
  }
  const tests = await testsOf(root, changed);
  console.log(`check:changed: ${changed.length} changed file(s), ${tests.length} test file(s)`);
  if (!(await hasPassed(root, INSTALL))) {
    process.exitCode = 1;
    return;
  }
  const commands = await staticCommands(root, changed);
  const results = await Promise.all(commands.map((command) => hasPassed(root, command)));
  if (tests.length > 0) {
    results.push(await hasPassed(root, ["bun", "scripts/pre-review-tests.ts", ...tests]));
  }
  if (results.includes(false)) {
    console.log("check:changed failed");
    process.exitCode = 1;
    return;
  }
  console.log("check:changed passed");
}

if (Bun.main === import.meta.path) {
  const root = Bun.fileURLToPath(new URL("..", import.meta.url));
  const named = Bun.argv.slice(2);
  if (!(await isOnPinnedBun(root, "check-changed", named))) {
    process.exit(UNPINNED_EXIT);
  }
  await main(root, named);
}
