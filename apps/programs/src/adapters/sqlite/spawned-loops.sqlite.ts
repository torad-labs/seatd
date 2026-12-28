import type { ProgramPlan } from "@seatd/program/reactions";
import type { Receipt } from "../../run/reactions.types.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type SpawnedLoopState = "running" | "settled" | "cancelled" | "failed";

interface SpawnedLoopRecord {
  readonly child: string;
  readonly parent: string;
  readonly isBatch: boolean;
  readonly wakeScope: string;
  readonly wakeKey: string;
  readonly wakeEvent: string;
  readonly state: SpawnedLoopState;
  readonly plan: ProgramPlan;
}

interface StoredLoopRow {
  readonly child: string;
  readonly parent: string;
  readonly isBatch: number;
  readonly wakeScope: string;
  readonly wakeKey: string;
  readonly wakeEvent: string;
  readonly state: SpawnedLoopState;
  readonly planJson: string;
}

const LOOP_SELECT_COLUMNS = `
  child,
  parent,
  is_batch AS isBatch,
  wake_scope AS wakeScope,
  wake_key AS wakeKey,
  wake_event AS wakeEvent,
  state,
  plan_json AS planJson
`;

const LOOP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS spawned_loops(
    child TEXT PRIMARY KEY,
    parent TEXT NOT NULL,
    is_batch INTEGER NOT NULL,
    wake_scope TEXT NOT NULL,
    wake_key TEXT NOT NULL,
    wake_event TEXT NOT NULL,
    state TEXT NOT NULL,
    plan_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS spawned_loops_parent_idx ON spawned_loops(parent);
  CREATE TABLE IF NOT EXISTS subprogram_receipts(
    run TEXT NOT NULL,
    operation TEXT NOT NULL,
    receipt_json TEXT NOT NULL,
    PRIMARY KEY(run, operation)
  );
`;

function decodeRow(row: StoredLoopRow): SpawnedLoopRecord {
  return {
    child: row.child,
    parent: row.parent,
    isBatch: row.isBatch !== 0,
    wakeScope: row.wakeScope,
    wakeKey: row.wakeKey,
    wakeEvent: row.wakeEvent,
    state: row.state,
    plan: JSON.parse(row.planJson),
  };
}

class SpawnedLoopStore {
  private readonly db: WorkflowStore["db"];

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(LOOP_SCHEMA)).immediate();
  }

  register(record: SpawnedLoopRecord): void {
    let batchFlag = 0;
    if (record.isBatch) {
      batchFlag = 1;
    }
    this.db.run(
      `INSERT INTO spawned_loops(child, parent, is_batch, wake_scope, wake_key, wake_event, state, plan_json)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(child) DO UPDATE SET
         parent=excluded.parent,
         is_batch=excluded.is_batch,
         wake_scope=excluded.wake_scope,
         wake_key=excluded.wake_key,
         wake_event=excluded.wake_event,
         state=excluded.state,
         plan_json=excluded.plan_json`,
      [
        record.child,
        record.parent,
        batchFlag,
        record.wakeScope,
        record.wakeKey,
        record.wakeEvent,
        record.state,
        JSON.stringify(record.plan),
      ],
    );
  }

  read(child: string): SpawnedLoopRecord | undefined {
    const row = this.db
      .query<StoredLoopRow, [string]>(`SELECT ${LOOP_SELECT_COLUMNS} FROM spawned_loops WHERE child=?`)
      .get(child);
    if (row === null) {
      return undefined;
    }
    return decodeRow(row);
  }

  childrenOf(parentIds: readonly string[]): SpawnedLoopRecord[] {
    if (parentIds.length === 0) {
      return [];
    }
    const placeholders = parentIds.map(() => "?").join(",");
    return this.db
      .query<StoredLoopRow, string[]>(
        `SELECT ${LOOP_SELECT_COLUMNS} FROM spawned_loops WHERE parent IN (${placeholders}) ORDER BY rowid ASC`,
      )
      .all(...parentIds)
      .map(decodeRow);
  }

  openLoops(): SpawnedLoopRecord[] {
    return this.db
      .query<StoredLoopRow, []>(
        `SELECT ${LOOP_SELECT_COLUMNS} FROM spawned_loops WHERE state='running' ORDER BY rowid ASC`,
      )
      .all()
      .map(decodeRow);
  }

  markState(child: string, state: SpawnedLoopState): void {
    this.db.run("UPDATE spawned_loops SET state=? WHERE child=?", [state, child]);
  }

  saveReceipt(run: string, operation: string, options: { readonly receipt: Receipt }): void {
    this.db.run(
      `INSERT INTO subprogram_receipts(run, operation, receipt_json)
       VALUES(?,?,?)
       ON CONFLICT(run, operation) DO UPDATE SET receipt_json=excluded.receipt_json`,
      [run, operation, JSON.stringify(options.receipt)],
    );
  }

  readReceipt(run: string, operation: string): Receipt | undefined {
    const row = this.db
      .query<{ receiptJson: string }, [string, string]>(
        "SELECT receipt_json AS receiptJson FROM subprogram_receipts WHERE run=? AND operation=?",
      )
      .get(run, operation);
    if (row === null) {
      return undefined;
    }
    return JSON.parse(row.receiptJson);
  }
}

export type { SpawnedLoopRecord, SpawnedLoopState };
export { SpawnedLoopStore };
