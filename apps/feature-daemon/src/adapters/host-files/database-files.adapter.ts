import { chmodSync, closeSync, lstatSync, openSync } from "node:fs";

const PERMISSIONS = 0o1000;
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

/** Never create over a lost open authority file or follow a replacement link. */
export function prepareAttemptFile(path: string): { readonly isNew: boolean; verify(): void } {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined && (!existing.isFile() || existing.nlink !== 1 || existing.size === 0)) {
    throw new Error("invalid attempt lease file");
  }
  // A journal without its database is not a new environment lineage. Never chmod through a link.
  for (const suffix of [...WAL_COMPANION_SUFFIXES, "-journal"]) {
    const name = `${path}${suffix}`;
    const companion = lstatSync(name, { throwIfNoEntry: false });
    if (companion !== undefined) {
      if (existing === undefined || !companion.isFile() || companion.nlink !== 1) {
        throw new Error("invalid attempt lease companion");
      }
      chmodSync(name, OWNER_ONLY_FILE_MODE);
    }
  }
  if (existing === undefined) {
    closeSync(openSync(path, "wx", OWNER_ONLY_FILE_MODE));
  }
  chmodSync(path, OWNER_ONLY_FILE_MODE);
  const opened = lstatSync(path);
  return {
    isNew: existing === undefined,
    verify(): void {
      const current = lstatSync(path);
      if (
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        current.size === 0 ||
        current.nlink !== 1 ||
        current.mode % PERMISSIONS !== OWNER_ONLY_FILE_MODE ||
        !current.isFile()
      ) {
        throw new Error("attempt lease file changed");
      }
    },
  };
}
