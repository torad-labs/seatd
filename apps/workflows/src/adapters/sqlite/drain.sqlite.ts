import { Database } from "bun:sqlite";
import type { Graph } from "../../run/graph.types.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

/** Stage on a private path; never add a trigger to the original store. */
function historical(path: string): Database {
  const db = new Database(path, { readonly: true });
  db.run("PRAGMA busy_timeout=5000");
  return db;
}

function fenced(db: Database): boolean {
  return (
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name='drain_old_admission'",
      )
      .get() !== null
  );
}

function stageDrain(source: Pick<WorkflowStore, "db">, path: string): void {
  source.db.run("VACUUM INTO ?", [path]);
  using copy = new WorkflowStore(path);
  // The published image is one file. Commit the fence there, never in a staged WAL.
  copy.db.run("PRAGMA journal_mode = DELETE");
  copy.db.run(`CREATE TRIGGER drain_old_admission BEFORE INSERT ON runs
 BEGIN SELECT RAISE(ABORT, 'Rehearsal: drain existing runs before admitting a new workflow'); END;`);
}

interface Barrier {
  readonly run: string;
  readonly kind: "running" | "cleanup" | "effect" | "case";
  readonly id: string;
}

function obligations(graph: Graph): Barrier[] {
  const result: Barrier[] = [];
  const { id: run } = graph;
  if (graph.status === "running") {
    result.push({ run, kind: "running", id: run });
  }
  for (const effect of graph.effects) {
    if (effect.cleanup === "required") {
      result.push({ run, kind: "cleanup", id: effect.id });
    }
    if (effect.state !== "settled" && effect.state !== "revoked") {
      result.push({ run, kind: "effect", id: effect.id });
    }
  }
  for (const question of graph.cases) {
    if (!(question.answer || question.isWithdrawn === true)) {
      result.push({ run, kind: "case", id: question.id });
    }
  }
  return result;
}

interface Inventory {
  readonly blockers: readonly Barrier[];
  readonly plans: readonly string[];
  readonly archived: readonly string[];
}

/** One consistent read. Never translate active graphs, clear a fence or settle an uncertain operation. */
function inventory(store: WorkflowStore): Inventory {
  const { db } = store;
  return db.transaction(() => {
    const plans = db
      .query<{ digest: string }, []>("SELECT digest FROM plans ORDER BY digest")
      .all()
      .map((row) => row.digest);
    const archived = db
      .query<{ id: string }, []>("SELECT run AS id FROM endings EXCEPT SELECT id FROM runs ORDER BY id")
      .all()
      .map((row) => row.id);
    const blockers = store.list().flatMap(({ id }) => obligations(store.read(id)));
    return { plans, archived, blockers };
  })();
}

export { fenced, historical, inventory, stageDrain };
