import { chmodSync, closeSync, openSync } from "node:fs";

const OWNER_ONLY_FILE_MODE = 0o600;
/** The files SQLite keeps beside a database in WAL mode. */
const WAL_COMPANION_SUFFIXES: readonly string[] = ["-wal", "-shm"];
const MISSING = "ENOENT";

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Sets an existing file to 0600; a file that is not there is left not there. */
function sealIfPresent(path: string): void {
  try {
    chmodSync(path, OWNER_ONLY_FILE_MODE);
  } catch (error) {
    if (codeOf(error) !== MISSING) {
      throw error;
    }
  }
}

/**
 * Makes `seatd.db` owner-only before SQLite opens it: created 0600 when it is not there, and set to 0600 when an
 * earlier daemon left it wider. SQLite gives the `-wal` and `-shm` it creates the database's own mode, so a fresh
 * database is owner-only in all three; a pair an earlier daemon left keeps its mode, so the daemon seals it once open.
 * The files hold every declared seat's launch environment. `Bun.write` takes no mode and Bun has no chmod, so this is
 * the host-files adapter's `node:fs` exception (11-bun-native-policy.md). Throws when the file cannot be made
 * owner-only, so the daemon never starts on a database another user can read.
 */
export function sealDatabaseFile(path: string): void {
  // "a" is O_CREAT without O_TRUNC: it never empties a database that is there, and creates one 0600.
  closeSync(openSync(path, "a", OWNER_ONLY_FILE_MODE));
  // A restrictive umask can only remove bits, and a file that was there keeps its own mode until this.
  chmodSync(path, OWNER_ONLY_FILE_MODE);
}

/** Sets the `-wal` and `-shm` beside an open database to 0600, those that are there. */
export function sealDatabaseCompanions(path: string): void {
  for (const suffix of WAL_COMPANION_SUFFIXES) {
    sealIfPresent(`${path}${suffix}`);
  }
}
