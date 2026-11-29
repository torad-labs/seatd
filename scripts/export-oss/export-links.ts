// Where a link the public export copies reaches, found the way the filesystem finds it, over the copy's own tree:
// component by component, in order, from the link's folder, each link followed as it is reached, so a `..` after a
// folder link climbs from where the link leads, not from where it lies. A `..` at the copy's top leaves it, as it
// does on disk, and more than MOST_HOPS links on the way is a loop. A link reaches a path the copy holds, or it is a
// symlink hit.
import type { Entry } from "./export-copy.ts";

/**
 * How many links one lookup follows, the link it starts from among them, before the chain is taken for a loop: Linux
 * follows 40 and refuses the 41st (MAXSYMLINKS); macOS refuses past 32, so the export takes the larger, where every
 * chain it lets pass resolves on Linux.
 */
const MOST_HOPS = 40;

/** The folder `path` lies in, "" for the copy's top. */
function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** Each folder `paths` hold, as a path of its own, so a folder holding only a link is swept like any other name. */
function foldersOf(paths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      folders.add(parts.slice(0, depth).join("/"));
    }
  }
  return [...folders];
}

/**
 * The names of a link's target, in order: an empty name and `.` each stand for the folder they are in, so both are
 * read as `.`, which the walk checks is a folder, as the filesystem does for `k/.` or `k/`. An absolute target is
 * refused before its names are read.
 */
function namesOf(path: string): string[] {
  return path.split("/").map((name) => name || ".");
}

/** Where a walk through the copy stands: the folders it is in from the top, the names left, and the hops left. */
interface Walk {
  readonly at: string[];
  readonly left: string[];
  hops: number;
}

/** What the copy holds, as a walk reads it: its links and their targets, and which of its paths are folders. */
interface Tree {
  readonly links: ReadonlyMap<string, string>;
  readonly folders: ReadonlySet<string>;
}

/**
 * Takes the walk's next name: `..` climbs one folder, or leaves the copy at its top; a link puts its target's names
 * in front of the names left, read from the link's own folder, and an absolute target leaves; any other name is
 * stepped into when it is the last or a folder the copy holds, since the filesystem goes no further through a file
 * or a name that is not there. Gives false when the walk leaves the copy, stops, or runs out of hops.
 */
function stepped(walk: Walk, tree: Tree): boolean {
  const name = walk.left.shift() ?? "";
  if (name === "..") {
    return walk.at.pop() !== undefined;
  }
  if (name === ".") {
    // The folder the walk is in, which must be one: the copy's top, or a folder the copy holds.
    return walk.at.length === 0 || tree.folders.has(walk.at.join("/"));
  }
  const path = [...walk.at, name].join("/");
  const target = tree.links.get(path);
  if (target === undefined) {
    walk.at.push(name);
    return walk.left.length === 0 || tree.folders.has(path);
  }
  walk.hops -= 1;
  if (walk.hops < 0 || target.startsWith("/")) {
    return false;
  }
  walk.left.unshift(...namesOf(target));
  return true;
}

/**
 * Where `target`, read from the folder `from` (relative to the copy), reaches through the copy's links, as a path
 * relative to the copy, or undefined when it leaves the copy or loops.
 */
function reached(from: string, { target, tree }: { target: string; tree: Tree }): string | undefined {
  if (target.startsWith("/")) {
    return undefined;
  }
  // The folder a link lies in is a path the copy holds, so its names are plain ones; only a target's need reading.
  // The link this lookup starts from is the first of the links it follows, so one hop is spent before it walks.
  const walk: Walk = {
    at: from.split("/").filter((name) => name !== ""),
    left: namesOf(target),
    hops: MOST_HOPS - 1,
  };
  while (walk.left.length > 0) {
    if (!stepped(walk, tree)) {
      return undefined;
    }
  }
  return walk.at.join("/");
}

/**
 * Whether the link `entry` reaches a file or folder the copy holds, found as the filesystem finds it: a target that
 * leaves the copy's top, reaches a path the copy does not hold, runs through a file, or loops reaches none. The
 * copy's top, "", is a folder it holds. `folders` are the folders the copy's files and links lie in.
 */
function isLinkInCopy(
  entry: Entry,
  {
    links,
    held,
    folders,
  }: { links: ReadonlyMap<string, string>; held: ReadonlySet<string>; folders: ReadonlySet<string> },
): boolean {
  const target = links.get(entry.path);
  if (target === undefined) {
    return held.has(entry.path);
  }
  const path = reached(folderOf(entry.path), { target, tree: { links, folders } });
  return path !== undefined && (path === "" || held.has(path));
}

export { folderOf, foldersOf, isLinkInCopy };
