/*
 * A database file of one test's own, in a folder made for it and removed with it. The folder is new on every run. A
 * name fixed under /tmp is shared by every run on the machine: a folder a different user's run left there cannot be
 * written to, `mkdir -p` reports nothing of it, and every file-backed test then fails to open its database.
 */

const OWN_FOLDER_PREFIX = "/tmp/seatd-";

/** The path of a database file not made yet, in a new folder that only this user can read. */
function ownDatabasePath(label: string): string {
  const made = Bun.spawnSync(["mktemp", "-d", `${OWN_FOLDER_PREFIX}${label}.XXXXXX`]);
  if (made.exitCode !== 0) {
    throw new Error(`no folder for the ${label} database: ${made.stderr.toString().trim()}`);
  }
  return `${made.stdout.toString().trim()}/seatd.db`;
}

/** Removes the file with the folder made for it, its write-ahead log and shared-memory file included. */
function removeOwnDatabase(path: string): void {
  const folder = path.slice(0, path.lastIndexOf("/"));
  if (!folder.startsWith(OWN_FOLDER_PREFIX)) {
    throw new Error(`not a database file made by ownDatabasePath: ${path}`);
  }
  Bun.spawnSync(["rm", "-rf", "--", folder]);
}

export { ownDatabasePath, removeOwnDatabase };
