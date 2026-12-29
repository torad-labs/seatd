import { Database } from "bun:sqlite";
import type { Cut } from "../../run/reactions.policy.ts";

type Cell = string | number | null;

/**
 * A program store as a release left it: the run `run`, written by that release's own reducer and
 * dumped table by table. The run is a made-up check with one tool in `/made-up/workspace`.
 */
interface StoredRun {
  readonly release: string;
  readonly kind: "proven" | "failed";
  readonly run: string;
  readonly cut: Pick<Cut, "phase" | "disposition" | "cleanup">;
  readonly userVersion: number;
  readonly objects: readonly { readonly sql: string }[];
  readonly tables: Readonly<Record<string, readonly Readonly<Record<string, Cell>>[]>>;
}

function storedRun(name: string): Promise<StoredRun> {
  return Bun.file(`${import.meta.dir}/../../../e2e/stored-runs/${name}.json`).json();
}

/** Puts the store back at `path`, with the schema and the schema version the release gave it. */
function restoreStore(path: string, stored: StoredRun): void {
  using db = new Database(path, { create: true });
  for (const { sql } of stored.objects) {
    db.run(sql);
  }
  for (const [table, rows] of Object.entries(stored.tables)) {
    for (const row of rows) {
      const columns = Object.keys(row);
      const names = columns.map((column) => `"${column}"`).join(", ");
      const marks = columns.map(() => "?").join(", ");
      db.query(`INSERT INTO "${table}" (${names}) VALUES (${marks})`).run(...Object.values(row));
    }
  }
  db.run(`PRAGMA user_version = ${stored.userVersion}`);
}

export type { StoredRun };
export { restoreStore, storedRun };
