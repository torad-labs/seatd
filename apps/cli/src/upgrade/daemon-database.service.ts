import { placeRoot } from "@seatd/client/root-finder";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { databaseSchemaAt } from "../adapters/sqlite/database-schema.sqlite.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { rootFailureOf } from "../cli/exit-codes.policy.ts";
import type { DatabaseState } from "./database-guard.policy.ts";

/*
 * The database a change to the installed build must not strand: the one each running seatd daemon of this user holds
 * open, wherever its root is (a drop-in's SEATD_ROOT, a second daemon on another root); the one the daemon's unit
 * would open, in the root its Environment= names (drop-ins included), for a daemon not running now; and the one this
 * shell's root names. The newest decides; one that cannot be read, or a daemon whose open files cannot be read, makes
 * it unknown. With no daemon running, no unit naming a root, and no database at this shell's root, there is none. A
 * root set only in a unit's EnvironmentFile= is not seen.
 */

/** How many descriptors of one daemon are read for its database: a daemon holds far fewer. */
const DESCRIPTOR_LIMIT = 65_536;
/**
 * The command names the daemon runs under, which alone holds seatd.db open: `seatd-daemon`, or `seatd` run as
 * `seatd daemon`. The other applets (a pipe per seat, the holder, the gateway) never open it and are not read.
 */
const DAEMON_COMMANDS: ReadonlySet<string> = new Set(["seatd", "seatd-daemon"]);

/** The database as read now, and its path, which the words about it name. */
interface DatabaseNow {
  readonly state: DatabaseState;
  readonly path: string;
}

/** Where the databases are looked for. */
interface DatabaseSources {
  readonly rootFlag: string | undefined;
  readonly env: Environment;
  readonly processes: ProcessFacts | undefined;
  /** The root the daemon's unit names, read only when asked. */
  unitRoot?(): Promise<string | undefined>;
}

/** Where a path's last name starts. */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The databases one process holds open, when it is a daemon; or why its open files could not be read. */
function heldBy(processes: ProcessFacts, pid: number): Result<readonly string[], string> {
  const fact = processes.fact(pid);
  if (fact.kind !== "known" || !DAEMON_COMMANDS.has(fact.value.command)) {
    return ok([]);
  }
  const paths = processes.openPaths(pid, DESCRIPTOR_LIMIT);
  if (paths.kind === "unreadable") {
    return err(
      `${fact.value.command} (pid ${pid}) runs, and which files it holds open cannot be read: ${paths.reason}`,
    );
  }
  if (paths.kind === "absent") {
    return ok([]);
  }
  return ok(paths.value.filter((path) => nameOf(path) === ROOT_FILE.database));
}

/** The databases this user's daemons hold open, or why one of them could not be read. */
function heldDatabases(sources: DatabaseSources): Result<readonly string[], string> {
  const { processes } = sources;
  if (processes === undefined) {
    return ok([]);
  }
  const pids = processes.ofUser();
  if (pids.kind === "unreadable") {
    return err(`this user's processes cannot be listed: ${pids.reason}`);
  }
  if (pids.kind === "absent") {
    return ok([]);
  }
  const paths: string[] = [];
  for (const pid of pids.value) {
    const held = heldBy(processes, pid);
    if (!held.ok) {
      return held;
    }
    paths.push(...held.value);
  }
  return ok(paths);
}

/** The database the daemon's unit would open, when its unit names a root. */
async function unitDatabase(sources: DatabaseSources): Promise<string | undefined> {
  const root = await sources.unitRoot?.();
  if (root === undefined) {
    return undefined;
  }
  return pathInRoot(root, ROOT_FILE.database);
}

/** Of several databases read, the one that decides: any that cannot be read, else the newest, else none. */
function decidingOf(read: readonly DatabaseNow[], fallback: string): DatabaseNow {
  const unreadable = read.find((one) => one.state.kind === "unreadable");
  if (unreadable !== undefined) {
    return unreadable;
  }
  let newest: DatabaseNow = { state: { kind: "absent" }, path: fallback };
  let newestSchema = -1;
  for (const one of read) {
    if (one.state.kind === "at" && one.state.schema > newestSchema) {
      newest = one;
      newestSchema = one.state.schema;
    }
  }
  return newest;
}

/** The database a change must not strand, as read now: see above. */
async function databaseNow(sources: DatabaseSources): Promise<DatabaseNow> {
  const root = await placeRoot({ rootFlag: sources.rootFlag, env: sources.env });
  if (!root.ok) {
    return {
      state: { kind: "unreadable", reason: rootFailureOf(root.error).reason },
      path: ROOT_FILE.database,
    };
  }
  const shellDatabase = pathInRoot(root.value, ROOT_FILE.database);
  const held = heldDatabases(sources);
  if (!held.ok) {
    return { state: { kind: "unreadable", reason: held.error }, path: "a running seatd daemon's database" };
  }
  const paths = new Set([shellDatabase, ...held.value]);
  const unit = await unitDatabase(sources);
  if (unit !== undefined) {
    paths.add(unit);
  }
  const read = await Promise.all(
    [...paths].map(async (path) => ({ state: await databaseSchemaAt(path), path })),
  );
  return decidingOf(read, shellDatabase);
}

export type { DatabaseNow, DatabaseSources };
export { databaseNow };
