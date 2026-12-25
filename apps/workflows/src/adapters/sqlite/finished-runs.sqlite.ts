import type { Database } from "bun:sqlite";
import type { WorkflowPlan } from "@seatd/workflow/plan";

/* What the removal of finished runs asks of the workflow store's database, and does there. */

/** What is kept of a run beside its graph. */
const PARTS = ["pipe_facts", "pipe_events", "derived_events", "translator_states", "cursors"];

/** The runs that finished at `at` or before and have nothing left to clean up. */
function finishedBy(db: Database, at: number): string[] {
  return db
    .query<{ id: string }, [number]>(
      `SELECT id FROM runs JOIN endings ON run=id
       WHERE at<=? AND status<>'running' AND cleanup=0 ORDER BY runs.rowid`,
    )
    .all(at)
    .map(({ id }) => id);
}

/** A plan that some run is on, or was on before it was migrated. */
function planBy(db: Database, digest: string): WorkflowPlan {
  const row = db.query<{ plan: string }, [string]>("SELECT plan FROM plans WHERE digest=?").get(digest);
  if (row === null) {
    throw new Error("unknown workflow plan");
  }
  return JSON.parse(row.plan);
}

/** Whether a run other than this one says anything of a path. */
function isNamedElsewhere(db: Database, id: string, path: string): boolean {
  const text = JSON.stringify(path).slice(1, -1);
  return (
    db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM runs WHERE id<>? AND instr(graph, ?)>0 LIMIT 1",
      )
      .get(id, text) !== null
  );
}

/** Removes a run, what was read for it, and the plans that no run left was ever on. */
function remove(db: Database, id: string): void {
  db.transaction(() => {
    for (const part of PARTS) {
      db.run(`DELETE FROM ${part} WHERE run=?`, [id]);
    }
    db.run("DELETE FROM runs WHERE id=?", [id]);
    // A graph names the plan it is on, and every plan it was migrated from.
    db.run("DELETE FROM plans WHERE NOT EXISTS (SELECT 1 FROM runs WHERE instr(runs.graph, plans.digest)>0)");
  }).immediate();
}

export { finishedBy, isNamedElsewhere, planBy, remove };
