// What Biome lints for a change: the files changed against main and every source file that imports one of them,
// directly or through others. Biome reports some findings in the importer: a caller that no longer awaits a function
// that turned async, a switch a new union member left open, an import of something newly deprecated. The whole tree
// is linted when a change can move what every file is held to.

import { TEMP_FOLDER } from "../environment.ts";
import { printedLine, programRun } from "../program-run.ts";
import { DECLARATION_FILE, globalTyping, parsedSource } from "./global-typing.ts";
import { importersAmong, type Readings, reaching, readingsOf, SOURCE_FILE } from "./import-graph.ts";
import {
  type Changes,
  changesFrom,
  FILE_MODE,
  LINK_MODE,
  mainBase,
  withoutHideMarks,
} from "./main-changes.ts";
import {
  namesFrom,
  objectTexts,
  type RootGit,
  rootGit,
  type TreeTexts,
  treeTexts,
  withIndexCopy,
  withoutTrailingSlash,
} from "./tree-texts.ts";

/**
 * A Biome config, at the root or nested, under its plain name or its hidden one, `.biome.jsonc`, the lock file, a
 * package's manifest and a TypeScript config move what every file is held to.
 */
const WHOLE_TREE_FILES = [
  /(?:^|\/)\.?biome\.jsonc?$/u,
  /^bun\.lock$/u,
  /(?:^|\/)package\.json$/u,
  /(?:^|\/)tsconfig[^/]*\.json$/u,
];

/** The change a scope is drawn for: the tree, the git that reads its repository, and what changed in it. */
interface Change extends Changes {
  readonly tree: TreeTexts;
  readonly git: RootGit;
}

/**
 * Why a changed source file lints the whole tree by how it types files that never import it, as `readings` tells it
 * now, or as main held it. A file that typed others on main and no longer does changed what they are held to as much
 * as one that starts to. A file that types others as it is now decides the scope, so main is read only when none does.
 */
function typingReason(change: Change, readings: Readings): string | undefined {
  const sources = change.changed.filter((path) => SOURCE_FILE.test(path));
  for (const path of sources) {
    const typing = readings.get(path)?.typing;
    if (typing !== undefined) {
      return `${path} ${typing}`;
    }
  }
  return mainReason(change, sources);
}

/**
 * Why what the changed `sources` held on main lints the whole tree, or undefined when they typed only importers.
 * The diff already named main's object for each, so only the files main holds are read, by their objects.
 */
function mainReason(change: Change, sources: readonly string[]): string | undefined {
  const objects = sources.map((path) => change.onMain.get(path)).filter((object) => object !== undefined);
  // TypeScript read a link on main as the file it pointed to, which a commit's tree does not hold at that path.
  const link = objects.find((object) => object.mode === LINK_MODE);
  if (link !== undefined) {
    return `${link.path} was a symbolic link on main`;
  }
  const files = objects.filter((object) => FILE_MODE.test(object.mode));
  const before = objectTexts(change.git, files);
  if (before === undefined) {
    return "git could not read the changed files as main holds them";
  }
  for (const file of files) {
    const typing = globalTyping(parsedSource({ path: file.path, text: before.get(file.path) ?? "" }));
    if (typing !== undefined) {
      return `${file.path} ${typing} on main`;
    }
  }
  return undefined;
}

/**
 * The first path main holds that holds no regular file now, as a FIFO or a socket, or undefined. Bun resolves no import
 * to such a path, so the import graph finds none of the files that import it, whatever else changed beside it.
 */
async function emptiedPath(change: Change): Promise<string | undefined> {
  const held = change.changed.filter((path) => change.onMain.has(path));
  const holding = await Promise.all(held.map((path) => change.tree.holdsFile(path)));
  return held.find((_, index) => holding[index] !== true);
}

/** Why the change lints the whole tree before any source is read, or undefined when none of these holds. */
async function wholeTreeReason(change: Change): Promise<string | undefined> {
  const [moved] = change.moved;
  if (moved !== undefined) {
    return `${moved} was deleted or renamed`;
  }
  // Bun resolves an import through a link to the path it points to, so the import graph files every importer of a
  // link under that path. A path main holds that turned into a link, or now points elsewhere, has its importers
  // filed under a file that did not change.
  const [link] = change.links;
  if (link !== undefined) {
    return `${link} is a symbolic link that changed, and imports reach a link as the file it points to`;
  }
  const emptied = await emptiedPath(change);
  if (emptied !== undefined) {
    return `${emptied} holds no regular file now, and no import resolves to it, so the files importing it are unknown`;
  }
  const setting = change.changed.find((path) => WHOLE_TREE_FILES.some((pattern) => pattern.test(path)));
  if (setting !== undefined) {
    return `${setting} changed`;
  }
  const declaration = change.changed.find((path) => SOURCE_FILE.test(path) && DECLARATION_FILE.test(path));
  if (declaration !== undefined) {
    return `${declaration} is a declaration file`;
  }
  return undefined;
}

/**
 * The real path of the folder `root`, the form Bun.resolveSync gives each import it resolves, so the import graph
 * compares like with like when the tree is reached through a symbolic link. Undefined when it cannot be read.
 */
function realPathOf(root: string): string | undefined {
  // No `-e`, which BSD's and macOS's realpath lack. The root exists, since git ran in it.
  const run = programRun(["realpath", "--", root], { cwd: root, env: Bun.env });
  if (!run.hasSucceeded) {
    return undefined;
  }
  return printedLine(run);
}

/** Why the scope is the whole tree when git cannot say what changed against main. */
const CHANGES_UNLISTED = "git could not list the files changed against main";

/** What the index names: what `git diff --raw -z` prints against main, and every path it tracks, or why it names none. */
type IndexNames = { readonly diff: string[]; readonly tracked: readonly string[] } | { readonly why: string };

/**
 * What `git diff --raw -z` against `base` names, run on a copy of the index made in `scratch`, and every path the
 * index tracks, or why it names nothing. Porcelain diff, which refreshes the index it reads, so a file whose stat
 * alone changed is no change. It runs once the copy's marks that hide a change on disk are cleared, since Biome lints
 * each file's copy on disk.
 */
async function rawDiff(git: RootGit, [base, scratch]: readonly [string, string]): Promise<IndexNames> {
  const args = ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", base];
  const raw = await withIndexCopy(git, {
    folder: scratch,
    use: (indexFile: string): IndexNames => {
      const tracked = withoutHideMarks(git, indexFile);
      if ("why" in tracked) {
        return tracked;
      }
      const diff = namesFrom(git, { args, failure: CHANGES_UNLISTED, indexFile });
      if ("why" in diff) {
        return diff;
      }
      return { diff: diff.names, tracked: tracked.names };
    },
  });
  return raw ?? { why: "the repository's index could not be named or copied" };
}

/**
 * Why a file the change reaches, but did not change, lints the whole tree, or undefined. One that types files that
 * never import it, as a declaration file or a `declare global` built from a changed type, carries the change to every
 * file it types, and no import names those.
 */
function reachedReason(
  readings: Readings,
  [reached, changed]: readonly [readonly string[], ReadonlySet<string>],
): string | undefined {
  for (const path of reached.filter((importer) => !changed.has(importer))) {
    if (DECLARATION_FILE.test(path)) {
      return `${path}, which the change reaches, is a declaration file`;
    }
    const typing = readings.get(path)?.typing;
    if (typing !== undefined) {
      return `${path}, which the change reaches, ${typing}`;
    }
  }
  return undefined;
}

/** What Biome lints for `change`, drawn from what the syntax trees of `sources`, every file whose imports count, tell. */
async function scopeFrom(change: Change, sources: readonly string[]): Promise<BiomeScope> {
  // The changed sources are read first: one that types files that never import it has the whole tree linted, and
  // then no other source is parsed.
  const changedReadings = await readingsOf(change.tree, change.changed);
  const typed = typingReason(change, changedReadings);
  if (typed !== undefined) {
    return { kind: "whole", why: typed };
  }
  const isChanged: ReadonlySet<string> = new Set(change.changed);
  const others = await readingsOf(
    change.tree,
    sources.filter((path) => !isChanged.has(path)),
  );
  const readings: Readings = new Map([...changedReadings, ...others]);
  const reached = reaching(importersAmong(change.tree.root, readings), change.changed);
  const carried = reachedReason(readings, [reached, isChanged]);
  if (carried !== undefined) {
    return { kind: "whole", why: carried };
  }
  // Biome given a path that holds no regular file, as a link to a folder or one that loops, reads through it or
  // fails. A link to a file stays, and Biome lints the file through it.
  const holding = await Promise.all(reached.map((path) => change.tree.holdsFile(path)));
  const paths = reached.filter((_, index) => holding[index]);
  if (paths.length === 0) {
    return {
      kind: "whole",
      why: "no path that changed against main holds a regular file, and main's own state is never taken as linted",
    };
  }
  return { kind: "paths", changed: paths.filter((path) => isChanged.has(path)).length, paths };
}

/** The files of a tree a scope is drawn from, relative to its root. */
interface ScopeFiles {
  /** Every file whose imports are read. */
  readonly sources: readonly string[];
  readonly changed: readonly string[];
}

/**
 * What Biome lints: the whole tree, with the reason, or the paths a change reaches that hold a regular file, relative
 * to the root, the first `changed` paths changed against main and the rest importing them, never none. A tree that changed
 * nothing against main, or changed only paths that hold no regular file, is linted whole, since main's own state is
 * never taken as linted.
 */
export type BiomeScope =
  | { readonly kind: "whole"; readonly why: string }
  | { readonly kind: "paths"; readonly changed: number; readonly paths: readonly string[] };

/** The `changed` paths and each of the `sources` that imports one of them, directly or through others. */
export async function lintScope(tree: TreeTexts, files: ScopeFiles): Promise<string[]> {
  return reaching(importersAmong(tree.root, await readingsOf(tree, files.sources)), files.changed);
}

/**
 * What Biome lints in the git tree at `tree`, from what changed against main, committed or not. Its scratch files, as
 * its copy of the index, go in `scratch`.
 */
export async function biomeScope(tree: string, scratch: string = TEMP_FOLDER): Promise<BiomeScope> {
  const root = withoutTrailingSlash(tree);
  const git = rootGit(root);
  if (git === undefined) {
    return {
      kind: "whole",
      why: "git could not run, or could not list the variables that point it elsewhere",
    };
  }
  const base = mainBase(git);
  if (base === undefined) {
    return { kind: "whole", why: "no main to compare with" };
  }
  const untracked = namesFrom(git, {
    args: ["ls-files", "-z", "--others", "--exclude-standard"],
    failure: CHANGES_UNLISTED,
  });
  if ("why" in untracked) {
    return { kind: "whole", why: untracked.why };
  }
  const raw = await rawDiff(git, [base, scratch]);
  if ("why" in raw) {
    return { kind: "whole", why: raw.why };
  }
  const real = realPathOf(root);
  if (real === undefined) {
    return { kind: "whole", why: "the tree's real path, which every import resolves to, could not be read" };
  }
  const committed = changesFrom(raw.diff);
  const changed = [...committed.changed, ...untracked.names];
  const change: Change = { ...committed, tree: treeTexts(real), git, changed };
  const why = await wholeTreeReason(change);
  if (why !== undefined) {
    return { kind: "whole", why };
  }
  if (changed.length === 0) {
    return {
      kind: "whole",
      why: "nothing changed against main, and main's own state is never taken as linted",
    };
  }
  return await scopeFrom(change, [...raw.tracked, ...untracked.names]);
}
