/*
 * A database file of one test's own, in a folder made for it and removed with it. The folder is new on every run. A
 * name fixed under /tmp is shared by every run on the machine: a folder a different user's run left there cannot be
 * written to, `mkdir -p` reports nothing of it, and every file-backed test then fails to open its database.
 */

/** The folders made here and not yet removed: only these are ever removed. */
const made = new Set<string>();

/** The path of a database file not made yet, in a new folder that only this user can read. */
function ownDatabasePath(label: string): string {
  const folder = Bun.spawnSync(["mktemp", "-d", `/tmp/seatd-${label}.XXXXXX`]);
  if (folder.exitCode !== 0) {
    throw new Error(`no folder for the ${label} database: ${folder.stderr.toString().trim()}`);
  }
  const path = folder.stdout.toString().trim();
  made.add(path);
  return `${path}/seatd.db`;
}

/** Removes the file with the folder made for it, its write-ahead log and shared-memory file included. */
function removeOwnDatabase(path: string): void {
  const folder = path.slice(0, path.lastIndexOf("/"));
  // The name alone proves nothing: a path that only looks like one made here is some other folder.
  if (!made.delete(folder)) {
    throw new Error(`not a database file made by ownDatabasePath: ${path}`);
  }
  Bun.spawnSync(["rm", "-rf", "--", folder]);
}

/** Runs `run` on the path of a database file not made yet, and removes what it left there. */
function withOwnDatabase(label: string, run: (path: string) => void): void {
  const path = ownDatabasePath(label);
  try {
    run(path);
  } finally {
    removeOwnDatabase(path);
  }
}

export { ownDatabasePath, removeOwnDatabase, withOwnDatabase };
