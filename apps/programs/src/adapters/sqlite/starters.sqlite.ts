import type { WorkflowStore } from "./workflows.sqlite.ts";

/** The seat that started a run, and the episode it was in then. */
interface Starter {
  readonly seat: string;
  readonly episode: string;
}

/** Who started each run a seat started. A run with no row here was started by the host. */
class Starters {
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.run(`CREATE TABLE IF NOT EXISTS run_starters(
 run TEXT PRIMARY KEY, seat TEXT NOT NULL, episode TEXT NOT NULL, at INTEGER NOT NULL)`);
  }

  of(run: string): Starter | undefined {
    const row = this.db
      .query<Starter, [string]>("SELECT seat, episode FROM run_starters WHERE run=?")
      .get(run);
    return row ?? undefined;
  }

  /** Records `starter` for `run` unless the run has one. True when this call recorded it. */
  record(run: string, starter: Starter, at: number): boolean {
    const { changes } = this.db.run(
      "INSERT OR IGNORE INTO run_starters(run, seat, episode, at) VALUES (?, ?, ?, ?)",
      [run, starter.seat, starter.episode, at],
    );
    return changes > 0;
  }

  forget(run: string): void {
    this.db.run("DELETE FROM run_starters WHERE run=?", [run]);
  }
}

export { type Starter, Starters };
