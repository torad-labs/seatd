import type { WorkflowStore } from "./workflows.sqlite.ts";

/** A seat as a run remembers it: its name, and the episode it was in when it acted. */
interface Starter {
  readonly seat: string;
  readonly episode: string;
}

/** What one seat episode did to a run: the request, how often it sent it, and when first and last. */
interface SeatAction extends Starter {
  readonly action: string;
  readonly times: number;
  readonly first: number;
  readonly last: number;
}

/**
 * Which seats started and changed each run. A run with no starter here was started by the host, and what the host or
 * a role does is not recorded. One row holds every repeat of one request by one seat episode, so a seat that sends
 * the same request in a loop adds no rows.
 */
class Starters {
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.run(`CREATE TABLE IF NOT EXISTS run_starters(
 run TEXT PRIMARY KEY, seat TEXT NOT NULL, episode TEXT NOT NULL, at INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS run_seat_actions(
 run TEXT NOT NULL, action TEXT NOT NULL, seat TEXT NOT NULL, episode TEXT NOT NULL,
 times INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
 PRIMARY KEY(run, action, seat, episode))`);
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

  /** Records that `seat` sent `action` for `run` at `at`, once more if it has before. */
  acted(run: string, action: string, seat: Starter, at: number): void {
    this.db.run(
      `INSERT INTO run_seat_actions(run, action, seat, episode, times, first, last) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(run, action, seat, episode) DO UPDATE SET times = times + 1, last = excluded.last`,
      [run, action, seat.seat, seat.episode, at, at],
    );
  }

  /** What seats did to `run`, the latest last. */
  actionsOf(run: string): SeatAction[] {
    return this.db
      .query<SeatAction, [string]>(
        `SELECT action, seat, episode, times, first, last FROM run_seat_actions
         WHERE run=? ORDER BY last, rowid`,
      )
      .all(run);
  }
}

export { type SeatAction, type Starter, Starters };
