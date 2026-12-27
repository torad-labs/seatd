import type { JsonObject } from "@seatd/protocol/json-value.types";

/*
 * The folders `seatd list` reads in the seat-roster tests: temporary git repositories made by git itself under a
 * private home folder, isolated from the user's git configuration, with a linked worktree, a folder inside a
 * repository, a detached head, a repository with no origin, and a folder in no repository. Every folder is fresh
 * under /tmp, and nothing here reaches a daemon.
 */

const ISOLATED_GIT: Readonly<Record<string, string>> = Object.fromEntries([
  ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
  ["GIT_CONFIG_GLOBAL", "/dev/null"],
  ["GIT_CONFIG_NOSYSTEM", "1"],
  ["GIT_AUTHOR_NAME", "roster"],
  ["GIT_AUTHOR_EMAIL", "roster@example.invalid"],
  ["GIT_COMMITTER_NAME", "roster"],
  ["GIT_COMMITTER_EMAIL", "roster@example.invalid"],
]);
/** How many digits of a commit the list shows for a detached head. */
const SHORT_COMMIT = 7;
/** The pid before the first row's. */
const FIRST_PID = 41_000;

/** Runs a command to its end, and refuses one that failed. */
async function ran(argv: readonly string[], cwd = "/"): Promise<string> {
  const child = Bun.spawn([...argv], { cwd, env: ISOLATED_GIT, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${argv.join(" ")} failed in ${cwd}: ${err}`);
  }
  return out.trim();
}

/** A repository at `path` with one commit on `branch`, and `origin` when one is given; answers its commit. */
async function repository(
  path: string,
  input: { readonly branch: string; readonly origin?: string },
): Promise<string> {
  await ran(["mkdir", "-p", path]);
  await ran(["git", "init", "-q", "-b", input.branch], path);
  await ran(["git", "commit", "-q", "--allow-empty", "-m", "first"], path);
  if (input.origin !== undefined) {
    await ran(["git", "remote", "add", "origin", input.origin], path);
  }
  return await ran(["git", "rev-parse", "HEAD"], path);
}

/** The folders of the world, by what each one is. */
interface RosterWorld {
  readonly dir: string;
  readonly home: string;
  /** acme/widgets by an SSH origin, on main; a folder inside it; and its linked worktree on feature/roster-tree. */
  readonly widgets: string;
  readonly core: string;
  readonly worktree: string;
  /** acme/gadgets by an HTTPS origin, on develop. */
  readonly gadgets: string;
  /** A repository with no origin, at ~/repos/plain. */
  readonly plain: string;
  /** acme/detached with its head detached at `detachedCommit`, the short commit the list shows. */
  readonly detached: string;
  readonly detachedCommit: string;
  /** A folder in no repository, at ~/scratch/loose. */
  readonly loose: string;
  /** A row of a running seat, idle unless its fields say otherwise; each row's pid is one past the last's. */
  row(seat: string, fields: JsonObject): JsonObject;
  /** Makes the folder unreadable, or readable again. */
  lock(folder: string, isLocked: boolean): Promise<void>;
  close(): Promise<void>;
}

/** Makes the world in a fresh folder under /tmp, its home folder inside it. */
async function rosterWorld(base?: { readonly dir: string; readonly home: string }): Promise<RosterWorld> {
  const dir = base?.dir ?? (await ran(["mktemp", "-d", "/tmp/seatd-roster-world.XXXXXX"]));
  const home = base?.home ?? `${dir}/home`;
  const widgets = `${home}/src/widgets`;
  const core = `${widgets}/packages/core`;
  const worktree = `${home}/src/widgets-wt`;
  const detached = `${home}/src/detached`;
  await repository(widgets, { branch: "main", origin: "git@github.com:acme/widgets.git" });
  await ran(["mkdir", "-p", core, `${home}/scratch/loose`]);
  await ran(["git", "worktree", "add", "-q", "-b", "feature/roster-tree", worktree], widgets);
  await repository(`${home}/src/gadgets`, {
    branch: "develop",
    origin: "https://github.com/acme/gadgets.git",
  });
  await repository(`${home}/repos/plain`, { branch: "main" });
  const commit = await repository(detached, { branch: "main", origin: "git@github.com:acme/detached.git" });
  await ran(["git", "checkout", "-q", "--detach"], detached);
  let pid = FIRST_PID;
  return {
    dir,
    home,
    widgets,
    core,
    worktree,
    gadgets: `${home}/src/gadgets`,
    plain: `${home}/repos/plain`,
    detached,
    detachedCommit: commit.slice(0, SHORT_COMMIT),
    loose: `${home}/scratch/loose`,
    row: (seat: string, fields: JsonObject): JsonObject => {
      pid += 1;
      return { seat, pid, exited: false, activity: "idle", ...fields };
    },
    lock: async (folder: string, isLocked: boolean): Promise<void> => {
      let mode = "755";
      if (isLocked) {
        mode = "000";
      }
      await ran(["chmod", mode, folder]);
    },
    close: async (): Promise<void> => {
      if (base === undefined) {
        await ran(["rm", "-rf", "--", dir]);
      }
    },
  };
}

/** The rails a tree line starts with, and how many cells each level of them takes. */
const RAILS = /^[│├└─ ]*/u;
const RAIL_CELLS = 3;
/** A seat's line, after its rails: its activity glyph, then its name. */
const SEAT_LINE = /^[●○◐✗?] (?<seat>\S+)/u;
const CELL_GAP = "  ";

/** Each seat of a printed tree with the headings it sits under, outermost first, its first line left out. */
function pathsOf(text: string): Readonly<Record<string, readonly string[]>> {
  const paths: Record<string, readonly string[]> = {};
  const headings: string[] = [];
  for (const line of text.trimEnd().split("\n").slice(1)) {
    const rails = RAILS.exec(line)?.[0] ?? "";
    const depth = Bun.stringWidth(rails) / RAIL_CELLS - 1;
    const content = line.slice(rails.length);
    const seat = SEAT_LINE.exec(content)?.groups?.seat;
    if (seat === undefined) {
      headings.length = depth;
      headings.push(content.split(CELL_GAP)[0] ?? "");
    } else {
      paths[seat] = headings.slice(0, depth);
    }
  }
  return paths;
}

export type { RosterWorld };
export { pathsOf, rosterWorld };
