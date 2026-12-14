import { placeRoot } from "@seatd/client/root-finder";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { databaseSchemaAt, SchemaReservations } from "../adapters/sqlite/database-schema.sqlite.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { rootFailureOf } from "../cli/exit-codes.policy.ts";
import type { DatabaseNow } from "./database-guard.policy.ts";

/*
 * The database a change to the installed build must not strand: the one each running seatd daemon of this user holds
 * open, the roots named by the service, manager or environment files even between restarts, and this shell's root.
 * Unknown sources are not evidence that there is no database.
 */

/** How many descriptors of one daemon are read for its database: a daemon holds far fewer. */
const DESCRIPTOR_LIMIT = 65_536;
/**
 * The command names the daemon runs under, which alone holds seatd.db open: `seatd-daemon`, or `seatd` run as
 * `seatd daemon`. The other applets (a pipe per seat, the holder, the gateway) never open it and are not read.
 */
const DAEMON_COMMANDS: ReadonlySet<string> = new Set(["seatd", "seatd-daemon"]);

/** Where the databases are looked for. */
interface DatabaseSources {
  readonly rootFlag: string | undefined;
  readonly env: Environment;
  readonly processes: ProcessFacts | undefined;
  unitRoots(): Promise<Result<readonly string[], string>>;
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
async function databaseNow(
  sources: DatabaseSources,
  paths: Set<string>,
  reservations?: SchemaReservations,
): Promise<DatabaseNow> {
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
  paths.add(shellDatabase);
  for (const path of held.value) {
    paths.add(path);
  }
  const roots = await sources.unitRoots();
  if (!roots.ok) {
    return { state: { kind: "unreadable", reason: roots.error }, path: "the daemon's database" };
  }
  for (const candidate of roots.value) {
    paths.add(pathInRoot(candidate, ROOT_FILE.database));
  }
  const read = await Promise.all(
    [...paths].map(async (path) => ({ state: await databaseSchemaAt(path, reservations), path })),
  );
  return decidingOf(read, shellDatabase);
}

/** A daemon may exit between reads. Keep every path it revealed until this swap is settled. */
class UpgradeDatabases implements Disposable {
  private readonly paths = new Set<string>();
  private readonly reservations = new SchemaReservations();
  private readonly sources: DatabaseSources;

  constructor(sources: DatabaseSources) {
    this.sources = sources;
  }

  read(stage?: "final"): Promise<DatabaseNow> {
    if (stage === "final") {
      return databaseNow(this.sources, this.paths, this.reservations);
    }
    return databaseNow(this.sources, this.paths);
  }

  [Symbol.dispose](): void {
    this.reservations[Symbol.dispose]();
  }
}

export { UpgradeDatabases };
