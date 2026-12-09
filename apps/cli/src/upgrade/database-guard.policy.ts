/*
 * Whether a build may be put in place over the database it would open. A daemon migrates seatd.db forward when it
 * starts and refuses one at a higher schema than its own, so a build whose schema is lower than the database's would
 * leave the daemon unable to start, and the services restarting it in a loop. The schema a build opens is what it
 * names in `version --json`; a build that predates that is judged by the schema written beside it when it was kept,
 * which it was running over; with neither, it is not put in place over a database at all.
 */

/** The database as read: none yet, the schema it is at, or why it could not be read. */
type DatabaseState =
  | { readonly kind: "absent" }
  | { readonly kind: "at"; readonly schema: number }
  | { readonly kind: "unreadable"; readonly reason: string };

/** Why a build may not be put in place over the database, as its code and the words that say what to do. */
interface DatabaseRefusal {
  readonly code: "DATABASE_NEWER" | "DATABASE_UNKNOWN";
  readonly reason: string;
  readonly hint: string;
}

const STAY_HINT =
  "a database is never taken back to an older schema; stay on this build, or move to a release at that schema or newer";

/**
 * Why the build `version` may not be put in place over the database at `path`, or undefined when it may. `schema` is
 * what the build names; `recorded` is what was written beside it when it was kept.
 */
function databaseRefusal(input: {
  readonly version: string;
  readonly schema: number | undefined;
  readonly recorded: number | undefined;
  readonly database: DatabaseState;
  readonly path: string;
}): DatabaseRefusal | undefined {
  const { database, version, path } = input;
  if (database.kind === "absent") {
    return undefined;
  }
  if (database.kind === "unreadable") {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `${path} cannot be read (${database.reason}), so whether seatd ${version} can open it is not known; nothing was replaced`,
      hint: "seatd doctor says whether this shell reaches the daemon's root; SEATD_ROOT or --root names it",
    };
  }
  const opens = input.schema ?? input.recorded;
  if (opens === undefined) {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `seatd ${version} does not say which database schema it opens, and ${path} is at schema ${database.schema}, so its daemon may not start; nothing was replaced`,
      hint: STAY_HINT,
    };
  }
  if (database.schema > opens) {
    return {
      code: "DATABASE_NEWER",
      reason: `${path} is at schema ${database.schema}, newer than the ${opens} seatd ${version} opens, so its daemon would not start; nothing was replaced`,
      hint: STAY_HINT,
    };
  }
  return undefined;
}

/** The schema to write beside the build being replaced: the one the database is at, which that build runs over. */
function schemaToRecord(database: DatabaseState): number {
  if (database.kind === "at") {
    return database.schema;
  }
  return 0;
}

export type { DatabaseRefusal, DatabaseState };
export { databaseRefusal, schemaToRecord };
