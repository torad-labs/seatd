import { Database } from "bun:sqlite";

/*
 * A root's seatd.db as `seatd upgrade`'s tests need one: an empty database at a given schema, as a daemon of that
 * schema leaves it, the command that moves it on, as a newer daemon's start does, and another process holding an
 * upgrade's lock, as a second run of `seatd upgrade` would. Beside it, a v1 workflow store with a run still going.
 */

/** Writes a database at `path` whose schema is `schema`, as a daemon that applied that many migrations leaves it. */
function writeDatabaseAt(path: string, schema: number): void {
  Bun.spawnSync(["mkdir", "-p", path.slice(0, path.lastIndexOf("/"))]);
  const database = new Database(path, { create: true });
  try {
    database.run("PRAGMA busy_timeout = 5000");
    database.run(`PRAGMA user_version = ${schema}`);
  } finally {
    database.close();
  }
}

/** Writes a workflow store at `path` as the v1 coordinator left it, with the one run `id` still running. */
function writeRunningWorkflowAt(path: string, id: string): void {
  Bun.spawnSync(["mkdir", "-p", path.slice(0, path.lastIndexOf("/"))]);
  const database = new Database(path, { create: true });
  try {
    database.run("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
    database.run("INSERT INTO runs VALUES (?, 'running')", [id]);
  } finally {
    database.close();
  }
}

/** A shell command that moves the database at `path` to `schema`, as a newer daemon's migration does when it starts. */
function migrateCommand(path: string, schema: number): string {
  const script = `const { Database } = require("bun:sqlite"); const d = new Database(${JSON.stringify(path)}); d.run("PRAGMA busy_timeout = 5000"); d.run("PRAGMA user_version = ${schema}"); d.close();`;
  return `'${process.execPath}' -e '${script}'`;
}

/** Another process holding the SQLite lock on `path`, as a running upgrade holds its folder's; and its end. */
async function holdLockInAnotherProcess(path: string): Promise<{ kill(): Promise<void> }> {
  const script = `const { Database } = require("bun:sqlite"); const d = new Database(${JSON.stringify(path)}, { create: true }); d.run("PRAGMA busy_timeout = 0"); d.run("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => d, 1000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const first = await reader.read();
  if (first.done === true) {
    throw new Error("the lock holder ended before it took the lock");
  }
  return {
    kill: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** A writer whose new schema is not visible to a read-only WAL snapshot yet. */
function pendingMigration(path: string, schema: number): Disposable & { commit(): void } {
  const writer = new Database(path);
  writer.run("PRAGMA journal_mode = WAL");
  writer.run("BEGIN IMMEDIATE");
  writer.run(`PRAGMA user_version = ${schema}`);
  return {
    commit: (): void => {
      writer.run("COMMIT");
    },
    [Symbol.dispose]: (): void => writer.close(),
  };
}

export {
  holdLockInAnotherProcess,
  migrateCommand,
  pendingMigration,
  writeDatabaseAt,
  writeRunningWorkflowAt,
};
