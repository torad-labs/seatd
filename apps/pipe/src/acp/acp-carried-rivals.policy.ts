/*
 * What a recovery root that could not be listed can hold (`acp-carried-rivals.adapter.ts`). A root is this user's own
 * private directory, which this build makes and alone writes under. What is at a root's name and is no directory, or
 * is another user's, is refused by every writer of this build: no row was ever recorded under it, so it is asked
 * nothing and keeps nothing from being done. A directory of this user's own that could not be listed is another
 * matter: what this user wrote earlier may lie in it, and what it holds is not known.
 */

/** What the system says is at a root's name, no link followed. */
interface RootStat {
  readonly isDirectory: boolean;
  readonly uid: number;
}

type EmptyRootWhy = "it is not a directory" | "it is another user's";

/**
 * Why nothing this build recorded can be under what is at a recovery root's name; nothing when something may be.
 * `self` is this user's id where the platform has one: without it, whose a directory is cannot be told, and it is
 * taken for one that may hold something.
 */
function emptyRootWhy(stat: RootStat, self: number | undefined): EmptyRootWhy | undefined {
  if (!stat.isDirectory) {
    return "it is not a directory";
  }
  if (self !== undefined && stat.uid !== self) {
    return "it is another user's";
  }
  return undefined;
}

export type { RootStat };
export { emptyRootWhy };
