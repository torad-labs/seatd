import { recordedSchema } from "../adapters/host-files/install-folder.adapter.ts";
import { type DatabaseNow, type DatabaseRefusal, databaseRefusal } from "./database-guard.policy.ts";

/*
 * Whether a build may be put in place over the database as it was just read: asked before `seatd upgrade` replaces
 * anything, and again after a restart that failed, so the way back it names is one a rollback would be let through.
 */

/** Why the build may not be put in place over the database as it was read, or undefined when it may. */
function refusalOver(
  database: DatabaseNow,
  build: {
    readonly version: string;
    readonly schema: number | undefined;
    /** The schema the build in place opens. */
    readonly inPlace: number | undefined;
    readonly shouldAbandonLegacyWorkflows: boolean;
  },
): DatabaseRefusal | undefined {
  return databaseRefusal({
    ...build,
    database: database.state,
    path: database.path,
    ...(database.writer !== undefined && { writer: database.writer }),
    ...(database.activeWorkflows !== undefined && { activeWorkflows: database.activeWorkflows }),
  });
}

/** The command that puts the build just replaced back over the database as it is now, or why it would be refused. */
async function rollbackAdvice(
  replaced: {
    readonly version: string;
    readonly folder: string;
    /** The schema the build now in place opens. */
    readonly inPlace: number | undefined;
  },
  database: DatabaseNow,
): Promise<string> {
  const refused = refusalOver(database, {
    version: replaced.version,
    schema: await recordedSchema(replaced.folder),
    inPlace: replaced.inPlace,
    shouldAbandonLegacyWorkflows: true,
  });
  if (refused !== undefined) {
    return `a rollback would be refused now: ${refused.reason}`;
  }
  let command = "seatd upgrade --rollback";
  if (database.activeWorkflows !== undefined) {
    command = `${command} --abandon-legacy-workflows`;
  }
  return `${command} puts the replaced build back`;
}

export { refusalOver, rollbackAdvice };
