// git run on the repository at one folder, whatever the environment points git at.

import { type ProgramRun, printedLine, programRun } from "./program-run.ts";

/**
 * The two variables of git's own list that carry config, set by `git -c` or `--config-env`. git keeps them when it
 * runs a submodule's git, so this git reads the config the caller's own git is given.
 */
const CONFIG_VARIABLES: ReadonlySet<string> = new Set(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]);

const MAINS = ["origin/main", "main"];

/**
 * This process's environment without the variables git drops when it runs a submodule's git: those
 * `git rev-parse --local-env-vars` lists, which point git at another repository, index or object store, but for its
 * config. git sets some for a hook it runs, as GIT_INDEX_FILE for a commit by path. Its other variables, such as
 * GIT_CONFIG_GLOBAL, stay. Undefined when git cannot list them.
 */
function rootGitEnv(): Record<string, string | undefined> | undefined {
  const listed = programRun(["git", "rev-parse", "--local-env-vars"], { cwd: process.cwd(), env: Bun.env });
  if (!listed.hasSucceeded) {
    return undefined;
  }
  const dropped = new Set(
    new TextDecoder()
      .decode(listed.out)
      .split("\n")
      .filter((name) => name !== "" && !CONFIG_VARIABLES.has(name)),
  );
  return Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !dropped.has(name)));
}

/** Runs git with `args` on the repository at one folder. */
export type RootGit = (args: readonly string[]) => ProgramRun;

/** git run on the repository at `root`. Undefined when git cannot run, or cannot list the variables it drops. */
export function rootGit(root: string): RootGit | undefined {
  const env = rootGitEnv();
  if (env === undefined) {
    return undefined;
  }
  return (args: readonly string[]): ProgramRun => programRun(["git", ...args], { cwd: root, env });
}

/** The commit the tree left main at: its merge base with origin/main, or with main when there is no remote. */
export function mainBase(git: RootGit): string | undefined {
  for (const main of MAINS) {
    const base = git(["merge-base", "HEAD", main]);
    if (base.hasSucceeded) {
      return printedLine(base);
    }
  }
  return undefined;
}
