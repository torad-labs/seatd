import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

/*
 * Whether a build may be put in place over the database it would open. A daemon migrates seatd.db forward when it
 * starts and refuses one at a higher schema than its own, so a build whose schema is lower than the database's would
 * leave the daemon unable to start, and the services restarting it in a loop. The schema a build opens is what it
 * names in `version --json`; a kept build is also judged by the schema written beside it when it was kept, the one it
 * opened while it ran; with neither, it is not put in place over a database at all.
 *
 * The database is the one each running seatd daemon of this user holds open, and the one this shell's root names
 * (daemon-database.service.ts), the newest of them deciding. When one of them cannot be read, a build that opens at
 * least the schema of the build in place is still let through: any database the daemon in place could open, it opens
 * too. That exception never overrides a known incompatibility.
 */

interface KnownDatabase {
  readonly path: string;
  readonly schema: number;
}

/** An incomplete reading can still prove that a build is too old. */
type DatabaseState =
  | { readonly kind: "absent" }
  | { readonly kind: "at"; readonly schema: number }
  | {
      readonly kind: "unreadable";
      readonly reason: string;
      readonly newest?: KnownDatabase;
    };

/** Active legacy v1 workflows (or an unreadable workflows store) beside `seatd.db`. */
interface ActiveLegacyWorkflows {
  readonly path: string;
  readonly runs: readonly string[];
  readonly unreadableReason?: string;
}

/** The database as read now, and its path, which the words about it name. */
interface DatabaseNow {
  readonly state: DatabaseState;
  readonly path: string;
  readonly writer?: string;
  readonly activeWorkflows?: ActiveLegacyWorkflows;
}

/** Unknown compatibility cannot rule out a downgrade. */
function mayOpenLess(target: number | undefined, current: number | undefined): boolean {
  return target === undefined || current === undefined || target < current;
}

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
 * what the build names, or the record kept beside it; `inPlace` is the schema the build
 * in place opens.
 */
function databaseRefusal(input: {
  readonly version: string;
  readonly schema: number | undefined;
  readonly inPlace: number | undefined;
  readonly database: DatabaseState;
  readonly path: string;
  readonly writer?: string;
  readonly activeWorkflows?: ActiveLegacyWorkflows;
  readonly shouldAbandonLegacyWorkflows?: boolean;
}): DatabaseRefusal | undefined {
  const { database, version, path, activeWorkflows } = input;
  if (input.writer !== undefined) {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `The previous program writer at ${input.writer} may still be active`,
      hint: "The installed build is unchanged. Keep it running, or drain the runs and disable the old coordinator before upgrading (systemctl --user disable --now seatd-workflows on Linux, launchctl bootout for its launch agent on macOS).",
    };
  }
  const shouldAbandon = input.shouldAbandonLegacyWorkflows === true;
  if (!shouldAbandon && activeWorkflows !== undefined && activeWorkflows.unreadableReason !== undefined) {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `${activeWorkflows.path} could not be read (${activeWorkflows.unreadableReason}), so active legacy workflows cannot be ruled out before upgrading to seatd ${version}`,
      hint: "inspect permissions or locks on workflows.sqlite, copy a drained store with `seatd workflow drain-copy SOURCE_ROOT --program-root PRIVATE_EMPTY_ROOT`, start the upgraded daemon on a fresh root, or pass `--abandon-legacy-workflows` to upgrade anyway (any active legacy v1 runs will not resume in place)",
    };
  }
  if (!shouldAbandon && activeWorkflows !== undefined && activeWorkflows.runs.length > 0) {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `${activeWorkflows.path} has active legacy workflows (${activeWorkflows.runs.join(", ")}) that cannot resume after upgrading to seatd ${version}`,
      hint: "drain the running workflows before upgrading, copy the drained store with `seatd workflow drain-copy SOURCE_ROOT --program-root PRIVATE_EMPTY_ROOT`, start the upgraded daemon on a fresh root, or pass `--abandon-legacy-workflows` to upgrade anyway (those legacy v1 runs will not resume in place)",
    };
  }
  const opens = input.schema;
  if (database.kind === "absent") {
    return undefined;
  }
  let newest: KnownDatabase | undefined;
  if (database.kind === "at") {
    newest = { path, schema: database.schema };
  } else {
    ({ newest } = database);
  }
  if (opens !== undefined && newest !== undefined && newest.schema > opens) {
    return {
      code: "DATABASE_NEWER",
      reason: `${newest.path} is at schema ${newest.schema}, newer than the ${opens} seatd ${version} opens, so its daemon would not start`,
      hint: STAY_HINT,
    };
  }
  if (database.kind === "unreadable") {
    if (!mayOpenLess(opens, input.inPlace)) {
      return undefined;
    }
    return {
      code: "DATABASE_UNKNOWN",
      reason: `${path} cannot be read (${database.reason}), so whether seatd ${version} can open it is not known`,
      hint: `seatd doctor says whether this shell reaches the daemon's root; ${SEATD_VARIABLE.root.current} or --root names it`,
    };
  }
  if (opens === undefined) {
    return {
      code: "DATABASE_UNKNOWN",
      reason: `seatd ${version} does not say which database schema it opens, and ${path} is at schema ${database.schema}, so its daemon may not start`,
      hint: STAY_HINT,
    };
  }
  return undefined;
}

export type { ActiveLegacyWorkflows, DatabaseNow, DatabaseRefusal, DatabaseState };
export { databaseRefusal, mayOpenLess };
