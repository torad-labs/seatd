import { Database } from "bun:sqlite";
import { type ArchivedRun, WorkflowStore } from "./workflows.sqlite.ts";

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

const DRAIN_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS drain_old_admission BEFORE INSERT ON runs
 BEGIN SELECT RAISE(ABORT, 'Rehearsal: drain existing runs before admitting a new workflow'); END;`;

function stageDrain(source: Pick<WorkflowStore, "db">, path: string): void {
  source.db.run("VACUUM INTO ?", [path]);
  using copy = new WorkflowStore(path);
  // The published image is one file. Commit the fence there, never in a staged WAL.
  copy.db.run("PRAGMA journal_mode = DELETE");
  copy.db.run(DRAIN_TRIGGER_SQL);
}

/**
 * Installs the legacy admission fence in place when an existing store has zero active v1 blockers.
 * Refuses if any running/unsettled v1 workflow remains so active work is never stranded silently.
 */
function fenceDrainedInPlace(store: WorkflowStore): void {
  if (fenced(store.db)) {
    return;
  }
  requireDrained(store.db);
  store.db.run(DRAIN_TRIGGER_SQL);
}

// Inspect before opening the writable store: even schema initialization
// would modify an undrained legacy image.
function requireDrained(db: Database): void {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) {
    return;
  }
  const blockers = db
    .query<{ graph: string }, []>("SELECT graph FROM runs")
    .all()
    .flatMap(({ graph }) => obligations(JSON.parse(graph)));
  if (blockers.length > 0) {
    const summary = blockers.map((b) => `${b.run}:${b.kind}(${b.id})`).join(", ");
    throw new Error(
      `Not an isolated program store: drain active v1 workflows before upgrading (${summary}), use drain-copy on a snapshot, or choose a fresh root`,
    );
  }
}

interface Barrier {
  readonly run: string;
  readonly kind: "running" | "cleanup" | "effect" | "case";
  readonly id: string;
}

function obligations(graph: ArchivedRun): Barrier[] {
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
  return store.db.transaction(() => {
    const plans = store.db
      .query<{ digest: string }, []>("SELECT digest FROM plans ORDER BY digest")
      .all()
      .map((row) => row.digest);
    const archived = store.db
      .query<{ id: string }, []>("SELECT run AS id FROM endings EXCEPT SELECT id FROM runs ORDER BY id")
      .all()
      .map((row) => row.id);
    const blockers = store.list().flatMap(({ id }) => obligations(store.read(id)));
    return { plans, archived, blockers };
  })();
}

export { fenceDrainedInPlace, fenced, historical, inventory, requireDrained, stageDrain };
