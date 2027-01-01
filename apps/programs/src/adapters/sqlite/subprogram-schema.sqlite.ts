import type { Extension } from "@seatd/program/reactions";
import { type Escrow, remaining, waiting } from "./link-escrow.sqlite.ts";
import { decode, isOpenLinkState, type Link, schema as linkSchema, type Row } from "./link-state.sqlite.ts";
import type { ReactionStore } from "./reactions.sqlite.ts";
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
  CREATE TABLE IF NOT EXISTS spawned_loop_epochs(
    child TEXT PRIMARY KEY REFERENCES spawned_loops(child),
    service_epoch INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subprogram_attempts(
    parent TEXT NOT NULL,
    operation TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    PRIMARY KEY(parent, operation)
  );
  CREATE TABLE IF NOT EXISTS subprogram_attempt_epochs(
    parent TEXT NOT NULL,
    operation TEXT NOT NULL,
    service_epoch INTEGER NOT NULL,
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
  options?: { readonly minServiceEpoch?: number },
): { readonly escrows: readonly Escrow[]; readonly attempts: number } {
  const minServiceEpoch = options?.minServiceEpoch;
  if (minServiceEpoch !== undefined) {
    const rows = db
      .query<{ escrowJson: string }, [string, number]>(
        `SELECT s.escrow_json AS escrowJson
         FROM spawned_loops s
         LEFT JOIN spawned_loop_epochs e ON e.child = s.child
         WHERE s.parent=? AND (s.state='running' OR COALESCE(e.service_epoch, 1) >= ?)
         ORDER BY s.rowid ASC`,
      )
      .all(parentId, minServiceEpoch);
    const epochAttempts = db
      .query<{ total: number }, [string, number]>(
        `SELECT count(*) AS total
         FROM subprogram_attempts a
         LEFT JOIN subprogram_attempt_epochs e ON e.parent = a.parent AND e.operation = a.operation
         WHERE a.parent=? AND COALESCE(e.service_epoch, 1) >= ?`,
      )
      .get(parentId, minServiceEpoch);
    const priorOpenLoops = db
      .query<{ total: number }, [string, number]>(
        `SELECT count(*) AS total
         FROM spawned_loops s
         LEFT JOIN spawned_loop_epochs e ON e.child = s.child
         WHERE s.parent=? AND s.state='running' AND COALESCE(e.service_epoch, 1) < ?`,
      )
      .get(parentId, minServiceEpoch);
    return {
      escrows: rows.map((row): Escrow => JSON.parse(row.escrowJson)),
      attempts: (epochAttempts?.total ?? 0) + (priorOpenLoops?.total ?? 0),
    };
  }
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

function hasForeignRunReference(db: WorkflowStore["db"], id: string): boolean {
  const linkRow = db
    .query<{ ok: number }, [string]>("SELECT 1 AS ok FROM extension_links WHERE child=? LIMIT 1")
    .get(id);
  if (linkRow !== null) {
    return true;
  }
  return (
    db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM batch_items WHERE run=? LIMIT 1").get(id) !== null
  );
}

function stepAncestorOf(
  db: WorkflowStore["db"],
  journal: ReactionStore,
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
  if (current.startsWith("batch:")) {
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
  journal: ReactionStore,
  options: { readonly run: string },
): number {
  let deadline = Number.MAX_SAFE_INTEGER;
  let current: string | null = options.run;
  while (current !== null) {
    const step = stepAncestorOf(db, journal, current);
    deadline = Math.min(deadline, step.deadline);
    current = step.next;
  }
  return deadline;
}

function activeExtensionAttempts(db: WorkflowStore["db"], id: string, minServiceEpoch?: number): number {
  if (minServiceEpoch === undefined) {
    const row = db
      .query<{ total: number }, [string]>("SELECT count(*) AS total FROM extension_attempts WHERE id=?")
      .get(id);
    return row?.total ?? 0;
  }
  const row = db
    .query<{ total: number }, [string, number]>(
      `SELECT count(*) AS total
       FROM extension_attempts a
       LEFT JOIN extension_attempt_epochs e ON e.id = a.id AND e.fingerprint = a.fingerprint
       WHERE a.id=? AND COALESCE(e.service_epoch, 1) >= ?`,
    )
    .get(id, minServiceEpoch);
  return row?.total ?? 0;
}

function computeAvailableEscrow(
  db: WorkflowStore["db"],
  journal: ReactionStore,
  options: { readonly id: string; readonly limits: Extension; readonly links: readonly Link[] },
): Escrow {
  const { id, limits, links } = options;
  const admission = journal.admission(id);
  let minServiceEpoch: number | undefined;
  if (admission.objective.mode === "service") {
    minServiceEpoch = journal.read(id).cut.serviceEpoch ?? 1;
  }
  let activeLinks = links;
  let openPriorLinks = 0;
  if (minServiceEpoch !== undefined) {
    activeLinks = links.filter(
      (link) => isOpenLinkState(link.state) || (link.serviceEpoch ?? 1) >= minServiceEpoch,
    );
    openPriorLinks = links.filter(
      (link) => isOpenLinkState(link.state) && (link.serviceEpoch ?? 1) < minServiceEpoch,
    ).length;
  }
  let subOptions: { readonly minServiceEpoch: number } | undefined;
  if (minServiceEpoch !== undefined) {
    subOptions = { minServiceEpoch };
  }
  const sub = readSubprogramEscrowUsage(db, id, subOptions);
  const escrows = [...activeLinks.map((link) => link.escrow), ...sub.escrows];
  const attempts = activeExtensionAttempts(db, id, minServiceEpoch) + openPriorLinks + sub.attempts;
  return remaining(limits, escrows, attempts);
}

function initExtensionTables(db: WorkflowStore["db"]): void {
  db.transaction(() => {
    db.run(linkSchema);
    db.run(SUBPROGRAM_SCHEMA);
  }).immediate();
}

export {
  ancestorCeilingOf,
  computeAvailableEscrow,
  hasForeignRunReference,
  initExtensionTables,
  readSubprogramEscrowUsage,
  SUBPROGRAM_SCHEMA,
};
