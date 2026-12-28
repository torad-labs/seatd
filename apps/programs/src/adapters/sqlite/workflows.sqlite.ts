import { Database } from "bun:sqlite";

interface Summary {
  id: string;
  status: string;
  revision: number;
  digest: string;
}

interface ArchivedEffect {
  readonly id: string;
  readonly state: string;
  readonly cleanup: string;
  readonly evidence?: string;
}

interface ArchivedCase {
  readonly id: string;
  readonly answer?: unknown;
  readonly isWithdrawn?: boolean;
}

interface ArchivedRun {
  readonly id: string;
  readonly digest: string;
  readonly status: string;
  readonly plan: unknown;
  readonly effects: readonly ArchivedEffect[];
  readonly cases: readonly ArchivedCase[];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS runs(
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL, graph TEXT NOT NULL, cleanup INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS plans(digest TEXT PRIMARY KEY, plan TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS endings(run TEXT PRIMARY KEY, at INTEGER NOT NULL);
  INSERT OR IGNORE INTO endings
    SELECT id, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM runs WHERE status<>'running';`;

class WorkflowStore implements Disposable {
  readonly db: Database;

  constructor(path: string) {
    const db = new Database(path, { create: true, strict: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA synchronous = FULL");
      db.run("PRAGMA foreign_keys = ON");
      db.transaction(() => {
        const version = db
          .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
          .get();
        if (version === null || version.version > 2) {
          throw new Error("unsupported workflows database version");
        }
        db.run(SCHEMA);
        if (version.version === 0) {
          db.run("PRAGMA user_version = 1");
        }
      }).immediate();
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  [Symbol.dispose](): void {
    this.db.close();
  }

  /** Whether a historical run had this ID and has been removed. */
  isRemoved(id: string): boolean {
    return (
      this.db
        .query<{ run: string }, [string]>(
          "SELECT run FROM endings WHERE run=? AND run NOT IN (SELECT id FROM runs)",
        )
        .get(id) !== null
    );
  }

  list(): Summary[] {
    return this.db.query<Summary, []>("SELECT id,status,revision,digest FROM runs ORDER BY rowid").all();
  }

  read(id: string): ArchivedRun {
    const row = this.db.query<{ graph: string }, [string]>("SELECT graph FROM runs WHERE id=?").get(id);
    if (row === null) {
      throw new Error("unknown workflow run");
    }
    return JSON.parse(row.graph);
  }
}

export type { ArchivedCase, ArchivedEffect, ArchivedRun, Summary };
export { WorkflowStore };
