// What a tree changed against main, as `git diff --raw` names it: the commit it left main at, each path it changed,
// each path that left it, and main's object for each path both hold. lint-scope.ts draws Biome's scope from it.

import { printedLine } from "../program-run.ts";
import { type FileObject, type Listed, namesFrom, type RootGit } from "./tree-texts.ts";

const MAINS = ["origin/main", "main"];
/** A change whose path the tree holds as main does: a change of content, or of type. */
const SAME_PATH_STATUS = /^[MT]/u;

/** An object main holds at a path, with its mode. */
interface MainObject extends FileObject {
  readonly mode: string;
}

/** One entry of `git diff --raw -z`: main's mode and object, the tree's mode, the status, and the path. */
interface RawEntry {
  readonly mode: string;
  readonly oid: string;
  readonly treeMode: string;
  readonly status: string;
  readonly path: string;
}

/**
 * What `git diff --raw -z --no-abbrev --no-renames` printed. Each entry is `:<main's mode> <the tree's mode> <main's
 * object> <the tree's object> <status>`, then its path. Rename detection is off whatever git's config says, so a
 * rename is a deletion and an addition, and no entry holds two paths.
 */
function rawEntries(fields: readonly string[]): RawEntry[] {
  const entries: RawEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const parts = (fields[index] ?? "").slice(1).split(" ");
    entries.push({
      mode: parts[0] ?? "",
      treeMode: parts[1] ?? "",
      oid: parts[2] ?? "",
      status: parts[4] ?? "",
      path: fields[index + 1] ?? "",
    });
  }
  return entries;
}

/** The tags `git ls-files -v` gives an entry marked skip-worktree, alone or with assume-unchanged. */
const SKIP_WORKTREE_TAGS: ReadonlySet<string> = new Set(["S", "s"]);

/** An entry `git ls-files -v -z` printed: its tag, a space, and its path. */
const pathOf = (entry: string): string => entry.slice(2);

/** Whether an entry is marked assume-unchanged, which `git ls-files -v` says by a tag in lower case. */
const isAssumed = (entry: string): boolean => entry.slice(0, 1) !== entry.slice(0, 1).toUpperCase();

/** Whether the repository is a sparse checkout, where git marks skip-worktree each path it leaves off disk. */
function isSparse(git: RootGit): boolean {
  const run = git.run(["config", "--bool", "core.sparseCheckout"]);
  return run.hasSucceeded && printedLine(run) === "true";
}

/** The skip-worktree entries among `entries` whose marks hide a change: all of them, but in a sparse checkout none. */
function hidingSkips(git: RootGit, entries: readonly string[]): string[] {
  if (isSparse(git)) {
    return [];
  }
  return entries.filter((entry) => SKIP_WORKTREE_TAGS.has(entry.slice(0, 1)));
}

/** The modes of a file whose object is its text, and of a symbolic link, whose object is the path it points to. */
export const FILE_MODE = /^100[0-7]{3}$/u;
export const LINK_MODE = "120000";

/** What changed against main, by path: each path the tree holds that changed, and each path that left it. */
export interface Changes {
  readonly changed: readonly string[];
  /** Each path deleted, a renamed file's old path among them. */
  readonly moved: readonly string[];
  /** Each changed path main holds too, with main's object. A path main lacks has none. */
  readonly onMain: ReadonlyMap<string, MainObject>;
  /** Each changed path main holds too that is a symbolic link now. */
  readonly links: readonly string[];
}

/** What changed against main, read from `git diff --raw -z --no-abbrev --no-renames`'s fields. */
export function changesFrom(fields: readonly string[]): Changes {
  const entries = rawEntries(fields);
  return {
    changed: entries.filter((entry) => entry.status !== "D").map((entry) => entry.path),
    moved: entries.filter((entry) => entry.status === "D").map((entry) => entry.path),
    links: entries
      .filter((entry) => SAME_PATH_STATUS.test(entry.status) && entry.treeMode === LINK_MODE)
      .map((entry) => entry.path),
    onMain: new Map(
      entries
        .filter((entry) => SAME_PATH_STATUS.test(entry.status))
        .map((entry) => [entry.path, { path: entry.path, mode: entry.mode, oid: entry.oid }]),
    ),
  };
}

/** The commit the tree left main at: its merge base with origin/main, or with main when there is no remote. */
export function mainBase(git: RootGit): string | undefined {
  for (const main of MAINS) {
    const base = git.run(["merge-base", "HEAD", main]);
    if (base.hasSucceeded) {
      return printedLine(base);
    }
  }
  return undefined;
}

/**
 * Clears, on the index at `indexFile`, the marks that have `git diff` take a file's copy on disk as its entry whatever
 * it holds: assume-unchanged, and skip-worktree but in a sparse checkout, where git marks each path it leaves off disk
 * and the diff would read each such path as deleted. Each mark takes a run of its own, since one run of
 * `git update-index` applies only the first of two to each path. Every path the index tracks, read from the listing
 * of the marks, so the tree's files take no second listing, or why the marks could not be listed or cleared.
 */
export function withoutHideMarks(git: RootGit, indexFile: string): Listed {
  const listed = namesFrom(git, {
    args: ["ls-files", "-v", "-z"],
    failure: "git could not list the marks of the index's entries",
    indexFile,
  });
  if ("why" in listed) {
    return listed;
  }
  const clears: readonly (readonly [string, readonly string[]])[] = [
    ["--no-assume-unchanged", listed.names.filter(isAssumed)],
    ["--no-skip-worktree", hidingSkips(git, listed.names)],
  ];
  for (const [flag, entries] of clears) {
    const input = entries.map((entry) => `${pathOf(entry)}\0`).join("");
    if (
      input !== "" &&
      !git.run(["update-index", flag, "-z", "--stdin"], { input, indexFile }).hasSucceeded
    ) {
      return { why: `git update-index ${flag} failed, so marks that hide a change on disk would stay` };
    }
  }
  return { names: listed.names.map(pathOf) };
}
