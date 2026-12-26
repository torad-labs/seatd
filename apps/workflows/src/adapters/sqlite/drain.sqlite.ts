import type { Graph } from "../../run/graph.types.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

/** A rehearsal may never fence the source. SQLite refuses to overwrite an existing populated database. */
function copyForDrain(source: WorkflowStore, destination: string): WorkflowStore {
  source.db.run("VACUUM INTO ?", [destination]);
  const copy = new WorkflowStore(destination);
  try {
    copy.db.run(`CREATE TRIGGER drain_old_admission BEFORE INSERT ON runs
 BEGIN SELECT RAISE(ABORT, 'Rehearsal: drain existing runs before admitting a new workflow'); END;`);
    return copy;
  } catch (error) {
    copy.db.close();
    throw error;
  }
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

export { copyForDrain, inventory };
