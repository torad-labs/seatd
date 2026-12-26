import { Database } from "bun:sqlite";
import type { Registration } from "../../extensions/fleet/managed.port.ts";
import type { StoredTask, TaskStore } from "../../extensions/fleet/task-store.port.ts";
import { managedStore, managedTables } from "./managed.sqlite.ts";

type Task = StoredTask["task"];
type Intervention = ReturnType<TaskStore["interventions"]>[number];

interface Row {
  readonly body: string;
  readonly archived: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  body TEXT NOT NULL,
  archived INTEGER NOT NULL,
  owner TEXT UNIQUE,
  PRIMARY KEY (id, attempt)
);
CREATE UNIQUE INDEX IF NOT EXISTS current_attempt ON attempts(id) WHERE archived = 0;
CREATE TABLE IF NOT EXISTS interventions (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS recent_interventions AFTER INSERT ON interventions
BEGIN
  DELETE FROM interventions WHERE seq <= NEW.seq - 64;
END;
`;

function decode(row: Row): StoredTask {
  // Rows predating fleet-current start at one without a migration or a write on read.
  const body: Task & { readonly revision?: number } = JSON.parse(row.body);
  const { revision = 1, ...task } = body;
  return { task, revision, isArchived: row.archived === 1 };
}

function connect(path: string): Database {
  const database = new Database(path, { create: true, strict: true });
  try {
    database.run("PRAGMA busy_timeout = 5000");
    database.run(SCHEMA);
    database.run(managedTables);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function saveTo(
  database: () => Database,
  managed: ReturnType<typeof managedStore>,
  releaseWork?: (record: Registration) => void,
): TaskStore["save"] {
  return (task: Task, mode: "claimed" | "visible" | "archived", { revision }: { revision: number }): void => {
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new RangeError("invalid fleet task revision");
    }
    // Close the receiver fence before relinquishing the claim, including supervision and archive paths.
    if (mode !== "claimed" && releaseWork !== undefined) {
      const record = managed.workLaunch(task);
      const assignment = record?.receipt.assignment;
      if (
        record?.request.scoped === true &&
        record.receipt.status === "ready" &&
        assignment?.id === task.id &&
        assignment.attempt === task.attempt
      ) {
        releaseWork(record);
      }
    }
    let owner: string | null = null;
    if (mode === "claimed") {
      owner = task.seatId;
    }
    database()
      .query<never, [string, number, string, number, string | null]>(
        `INSERT INTO attempts (id, attempt, body, archived, owner) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id, attempt) DO UPDATE SET
           body = excluded.body, archived = excluded.archived, owner = excluded.owner`,
      )
      .run(task.id, task.attempt, JSON.stringify({ ...task, revision }), Number(mode === "archived"), owner);
  };
}

/** The fleet file has its own lifetime and schema. Nothing is opened until the first operation. */
export function openFleetStore(
  path: string,
  releaseWork?: (record: Registration) => void,
): TaskStore & Disposable {
  let connection: Database | undefined;
  function database(): Database {
    connection ??= connect(path);
    return connection;
  }

  const managed = managedStore(database);
  return {
    ...managed,
    transaction: <T>(run: () => T): T => database().transaction(run).immediate(),
    list: () =>
      database()
        .query<Row, []>("SELECT body, archived FROM attempts WHERE archived = 0 ORDER BY rowid")
        .all()
        .map((row) => decode(row).task),
    interventions: () =>
      database()
        .query<{ body: string }, []>("SELECT body FROM interventions ORDER BY seq")
        .all()
        .map((row): Intervention => JSON.parse(row.body)),
    recordIntervention: (entry: Intervention): void => {
      database()
        .query<never, [string]>("INSERT INTO interventions(body) VALUES (?)")
        .run(JSON.stringify(entry));
    },
    active: (seatId: string): Task | undefined => {
      const row = database()
        .query<Row, [string]>("SELECT body, archived FROM attempts WHERE owner = ?")
        .get(seatId);
      if (row === null) {
        return undefined;
      }
      return decode(row).task;
    },
    get: (id: string, attempt?: number): StoredTask | undefined => {
      const row = database()
        .query<Row, [string, number | null]>(
          "SELECT body, archived FROM attempts WHERE id = ?1 AND (?2 IS NULL OR attempt = ?2) ORDER BY attempt DESC LIMIT 1",
        )
        .get(id, attempt ?? null);
      if (row === null) {
        return undefined;
      }
      return decode(row);
    },
    save: saveTo(database, managed, releaseWork),
    [Symbol.dispose]: () => connection?.close(),
  };
}
