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
 * open, wherever its root is (a drop-in's SEATD_ROOT, a second daemon on another root), and the one this shell's root
 * names, for a daemon not running now. The newest decides; one that cannot be read, or a seatd process whose open
 * files cannot be read, makes it unknown. With no daemon running and no database at this shell's root, there is none.
 */

/** How many descriptors of one seatd process are read for its database: a daemon holds far fewer. */
const DESCRIPTOR_LIMIT = 65_536;
/** The command names seatd's programs run under: `seatd`, and each applet linked to it, such as `seatd-daemon`. */
const SEATD_COMMAND = /^seatd/u;

/** The database as read now, and its path, which the words about it name. */
interface DatabaseNow {
  readonly state: DatabaseState;
  readonly path: string;
}

/** Where a path's last name starts. */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The databases one process holds open, when it is one of seatd's; or why its open files could not be read. */
function heldBy(processes: ProcessFacts, pid: number): Result<readonly string[], string> {
  const fact = processes.fact(pid);
  if (fact.kind !== "known" || !SEATD_COMMAND.test(fact.value.command)) {
    return ok([]);
  }
  const files = processes.openFiles(pid, DESCRIPTOR_LIMIT);
  if (files.kind === "unreadable") {
    return err(
      `${fact.value.command} (pid ${pid}) runs, and which files it holds open cannot be read: ${files.reason}`,
    );
  }
  if (files.kind === "absent") {
    return ok([]);
  }
  return ok(files.value.files.map((file) => file.path).filter((path) => nameOf(path) === ROOT_FILE.database));
}

/** The databases this user's seatd processes hold open, or why one of those processes could not be read. */
function heldDatabases(processes: ProcessFacts | undefined): Result<readonly string[], string> {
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

/** The database a change must not strand, as read now: see above. `processes` is undefined where none can be read. */
async function databaseNow(where: {
  readonly rootFlag: string | undefined;
  readonly env: Environment;
  readonly processes: ProcessFacts | undefined;
}): Promise<DatabaseNow> {
  const root = await placeRoot({ rootFlag: where.rootFlag, env: where.env });
  if (!root.ok) {
    return {
      state: { kind: "unreadable", reason: rootFailureOf(root.error).reason },
      path: ROOT_FILE.database,
    };
  }
  const shellDatabase = pathInRoot(root.value, ROOT_FILE.database);
  const held = heldDatabases(where.processes);
  if (!held.ok) {
    return { state: { kind: "unreadable", reason: held.error }, path: "a running seatd daemon's database" };
  }
  const paths = [...new Set([shellDatabase, ...held.value])];
  const read = await Promise.all(paths.map(async (path) => ({ state: await databaseSchemaAt(path), path })));
  return decidingOf(read, shellDatabase);
}

export type { DatabaseNow };
export { databaseNow };
