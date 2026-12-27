import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { writerHandoff } from "../adapters/host-files/writer-handoff.adapter.ts";
import {
  activeLegacyWorkflowsAt,
  databaseSchemaAt,
  SchemaReservations,
} from "../adapters/sqlite/database-schema.sqlite.ts";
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
  unitRoots(isFinal: boolean): Promise<readonly Result<string, string>[]>;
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

/** Collect every held path, even when another daemon's descriptors cannot be read. */
function heldDatabases(sources: DatabaseSources, paths: Set<string>): string | undefined {
  const { processes } = sources;
  const pids = processes?.ofUser();
  if (pids?.kind === "unreadable") {
    return `this user's processes cannot be listed: ${pids.reason}`;
  }
  if (processes === undefined || pids?.kind !== "known") {
    return undefined;
  }
  let reason: string | undefined;
  for (const pid of pids.value) {
    const held = heldBy(processes, pid);
    if (held.ok) {
      for (const path of held.value) {
        paths.add(path);
      }
    } else {
      reason ??= held.error;
    }
  }
  return reason;
}

/** Recovery needs a complete reading. A forward upgrade still has to open every known database. */
function decidingOf(read: readonly DatabaseNow[]): DatabaseNow {
  const unreadable = read.find((one) => one.state.kind === "unreadable");
  let newest: DatabaseNow = { state: { kind: "absent" }, path: ROOT_FILE.database };
  for (const one of read) {
    if (one.state.kind === "at" && (newest.state.kind !== "at" || one.state.schema > newest.state.schema)) {
      newest = one;
    }
  }
  if (unreadable?.state.kind === "unreadable" && newest.state.kind === "at") {
    return {
      path: unreadable.path,
      state: { ...unreadable.state, newest: { path: newest.path, schema: newest.state.schema } },
    };
  }
  return unreadable ?? newest;
}

/** The database a change must not strand, as read now: see above. */
async function databaseNow(
  sources: DatabaseSources,
  paths: Set<string>,
  reservations?: SchemaReservations,
): Promise<DatabaseNow> {
  const unknown: DatabaseNow[] = [];
  const root = await resolveRuntimeRoot({ rootFlag: sources.rootFlag, env: sources.env });
  if (root.ok) {
    paths.add(pathInRoot(root.value, ROOT_FILE.database));
  } else {
    unknown.push({
      state: { kind: "unreadable", reason: rootFailureOf(root.error).reason },
      path: ROOT_FILE.database,
    });
  }
  // A daemon can exit while systemd answers, or open its inherited root before reporting ready.
  let reason = heldDatabases(sources, paths);
  const isFinal = reservations !== undefined;
  const roots = await sources.unitRoots(isFinal);
  if (isFinal) {
    reason = heldDatabases(sources, paths) ?? reason;
  }
  if (reason !== undefined) {
    unknown.push({ state: { kind: "unreadable", reason }, path: "a running seatd daemon's database" });
  }
  for (const candidate of roots) {
    if (candidate.ok) {
      paths.add(pathInRoot(candidate.value, ROOT_FILE.database));
    } else {
      unknown.push({ state: { kind: "unreadable", reason: candidate.error }, path: "the daemon's database" });
    }
  }
  const read = await Promise.all(
    [...paths].map(async (path) => ({ state: await databaseSchemaAt(path, reservations), path })),
  );
  const decided = decidingOf([...unknown, ...read]);
  return withWorkflowState(paths, decided);
}

const WORKFLOW_SUFFIX = /workflows\.sqlite$/u;
async function withWorkflowState(paths: Set<string>, decided: DatabaseNow): Promise<DatabaseNow> {
  const workflowChecks = await Promise.all(
    [...paths].map(async (dbPath) => {
      const slash = dbPath.lastIndexOf("/");
      let workflowsPath = "workflows.sqlite";
      if (slash >= 0) {
        workflowsPath = `${dbPath.slice(0, slash)}/workflows.sqlite`;
      }
      const writer = await writerHandoff(workflowsPath.replace(WORKFLOW_SUFFIX, "workflows.sock"));
      const state = await activeLegacyWorkflowsAt(workflowsPath);
      return { path: workflowsPath, state, writer };
    }),
  );
  const writer = workflowChecks.find((entry) => entry.writer !== undefined)?.writer;
  if (writer !== undefined) {
    return { ...decided, writer };
  }
  const blocked = workflowChecks.find((entry) => entry.state.kind !== "none");
  if (blocked !== undefined && blocked.state.kind === "active") {
    return { ...decided, activeWorkflows: { path: blocked.path, runs: blocked.state.runs } };
  }
  if (blocked !== undefined && blocked.state.kind === "unreadable") {
    return {
      ...decided,
      activeWorkflows: { path: blocked.path, runs: [], unreadableReason: blocked.state.reason },
    };
  }
  return decided;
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
