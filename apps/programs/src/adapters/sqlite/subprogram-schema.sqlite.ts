import { type Escrow, waiting } from "./link-escrow.sqlite.ts";
import { decode, type Row } from "./link-state.sqlite.ts";
import type { reactions } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const SUBPROGRAM_SCHEMA = `
  CREATE TABLE IF NOT EXISTS spawned_loops(
    child TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    operation TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    is_batch INTEGER NOT NULL,
    batch_json TEXT,
    escrow_json TEXT NOT NULL,
    wake_scope TEXT NOT NULL,
    wake_key TEXT NOT NULL,
    wake_event TEXT NOT NULL,
    wake_pending INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    state TEXT NOT NULL,
    plan_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS spawned_loops_parent_idx ON spawned_loops(parent);
  CREATE TABLE IF NOT EXISTS subprogram_attempts(
    parent TEXT NOT NULL,
    operation TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    PRIMARY KEY(parent, operation)
  );
  CREATE TABLE IF NOT EXISTS subprogram_receipts(
    run TEXT NOT NULL,
    operation TEXT NOT NULL,
    receipt_json TEXT NOT NULL,
    PRIMARY KEY(run, operation)
  );
`;

function readSubprogramEscrowUsage(
  db: WorkflowStore["db"],
  parentId: string,
): { readonly escrows: readonly Escrow[]; readonly attempts: number } {
  const rows = db
    .query<{ escrowJson: string }, [string]>(
      "SELECT escrow_json AS escrowJson FROM spawned_loops WHERE parent=? ORDER BY rowid ASC",
    )
    .all(parentId);
  const attemptsRow = db
    .query<{ total: number }, [string]>("SELECT count(*) AS total FROM subprogram_attempts WHERE parent=?")
    .get(parentId);
  return {
    escrows: rows.map((row): Escrow => JSON.parse(row.escrowJson)),
    attempts: attemptsRow?.total ?? 0,
  };
}

function hasBatchItemsTable(db: WorkflowStore["db"]): boolean {
  return (
    db
      .query<{ ok: number }, []>(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='batch_items' LIMIT 1",
      )
      .get() !== null
  );
}

function hasForeignRunReference(db: WorkflowStore["db"], id: string): boolean {
  const linkRow = db
    .query<{ ok: number }, [string]>("SELECT 1 AS ok FROM extension_links WHERE child=? LIMIT 1")
    .get(id);
  if (linkRow !== null) {
    return true;
  }
  if (!hasBatchItemsTable(db)) {
    return false;
  }
  return (
    db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM batch_items WHERE run=? LIMIT 1").get(id) !== null
  );
}

function stepAncestorOf(
  db: WorkflowStore["db"],
  journal: ReturnType<typeof reactions>,
  current: string,
): { readonly next: string | null; readonly deadline: number } {
  if (current.startsWith("child:")) {
    const row = db.query<Row, [string]>("SELECT * FROM extension_links WHERE child=?").get(current);
    if (row?.state !== "running") {
      throw new Error("Inactive ancestor attachment");
    }
    const link = decode(row);
    waiting(journal.read(link.id).cut, link.port, link.trigger);
    if (Date.now() >= link.deadline) {
      throw new Error("Ancestor attachment expired");
    }
    return { next: link.id, deadline: link.deadline };
  }
  if (current.startsWith("batch:") && hasBatchItemsTable(db)) {
    const slotRow = db
      .query<{ client: string; state: string }, [string]>("SELECT client, state FROM batch_items WHERE run=?")
      .get(current);
    if (slotRow !== null) {
      if (slotRow.state !== "active") {
        throw new Error("Inactive ancestor batch slot");
      }
      return { next: slotRow.client, deadline: Number.MAX_SAFE_INTEGER };
    }
  }
  const loopRow = db
    .query<{ parent: string; state: string; deadline: number }, [string]>(
      "SELECT parent, state, deadline FROM spawned_loops WHERE child=?",
    )
    .get(current);
  if (loopRow === null) {
    return { next: null, deadline: Number.MAX_SAFE_INTEGER };
  }
  if (loopRow.state !== "running" || Date.now() >= loopRow.deadline) {
    throw new Error("Inactive or expired ancestor subprogram");
  }
  return { next: loopRow.parent, deadline: loopRow.deadline };
}

function ancestorCeilingOf(
  db: WorkflowStore["db"],
  journal: ReturnType<typeof reactions>,
  options: { readonly run: string },
): number {
  let deadline = Number.MAX_SAFE_INTEGER;
  let current: string | null = options.run;
  const visited = new Set<string>();
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const step = stepAncestorOf(db, journal, current);
    deadline = Math.min(deadline, step.deadline);
    current = step.next;
  }
  return deadline;
}

export { ancestorCeilingOf, hasForeignRunReference, readSubprogramEscrowUsage, SUBPROGRAM_SCHEMA };
