import type { WorkflowStore } from "./workflows.sqlite.ts";

const schema = "CREATE TABLE IF NOT EXISTS batch_takes(client TEXT PRIMARY KEY)";

/**
 * The batches whose caller chose `take`: whatever holds their places is stopped each time they cannot go on.
 * They are kept in the store, in a table of their own that an older release never reads, so a restart of the
 * program service does not forget what was asked.
 */
class BatchTakes {
  private readonly db: WorkflowStore["db"];

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(schema)).immediate();
  }

  add(id: string): void {
    this.db.run("INSERT OR IGNORE INTO batch_takes(client) VALUES(?)", [id]);
  }

  has(id: string): boolean {
    return this.db.query("SELECT 1 FROM batch_takes WHERE client=?").get(id) !== null;
  }

  delete(id: string): void {
    this.db.run("DELETE FROM batch_takes WHERE client=?", [id]);
  }

  /** In the order they were chosen. */
  all(): string[] {
    const rows = this.db.query<{ client: string }, []>("SELECT client FROM batch_takes ORDER BY rowid").all();
    return rows.map((row) => row.client);
  }
}

export { BatchTakes };
