import type { ProgramPlan } from "@seatd/program/reactions";
import type { Receipt } from "../../run/reactions.types.ts";
import type { Escrow } from "./link-escrow.sqlite.ts";
import { SUBPROGRAM_SCHEMA } from "./subprogram-schema.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type SpawnedLoopKind = "run" | "loop";
type SpawnedLoopState = "running" | "settled" | "cancelled" | "failed";

interface SpawnedLoopRecord {
  readonly child: string;
  readonly parent: string;
  readonly operation: string;
  readonly kind: SpawnedLoopKind;
  readonly subject: string;
  readonly isBatch: boolean;
  readonly batchJson: string | null;
  readonly escrow: Escrow;
  readonly wakeScope: string;
  readonly wakeKey: string;
  readonly wakeEvent: string;
  readonly isWakePending: boolean;
  readonly deadline: number;
  readonly state: SpawnedLoopState;
  readonly plan: ProgramPlan;
}

interface StoredLoopRow {
  readonly child: string;
  readonly parent: string;
  readonly operation: string;
  readonly kind: SpawnedLoopKind;
  readonly subject: string;
  readonly isBatch: number;
  readonly batchJson: string | null;
  readonly escrowJson: string;
  readonly wakeScope: string;
  readonly wakeKey: string;
  readonly wakeEvent: string;
  readonly wakePending: number;
  readonly deadline: number;
  readonly state: SpawnedLoopState;
  readonly planJson: string;
}

const LOOP_SELECT_COLUMNS = `
  child,
  parent,
  operation,
  kind,
  subject,
  is_batch AS isBatch,
  batch_json AS batchJson,
  escrow_json AS escrowJson,
  wake_scope AS wakeScope,
  wake_key AS wakeKey,
  wake_event AS wakeEvent,
  wake_pending AS wakePending,
  deadline,
  state,
  plan_json AS planJson
`;

function decodeRow(row: StoredLoopRow): SpawnedLoopRecord {
  return {
    child: row.child,
    parent: row.parent,
    operation: row.operation,
    kind: row.kind,
    subject: row.subject,
    isBatch: row.isBatch !== 0,
    batchJson: row.batchJson,
    escrow: JSON.parse(row.escrowJson),
    wakeScope: row.wakeScope,
    wakeKey: row.wakeKey,
    wakeEvent: row.wakeEvent,
    isWakePending: row.wakePending !== 0,
    deadline: row.deadline,
    state: row.state,
    plan: JSON.parse(row.planJson),
  };
}

class SpawnedLoopStore {
  private readonly db: WorkflowStore["db"];

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(SUBPROGRAM_SCHEMA)).immediate();
  }

  register(record: SpawnedLoopRecord): void {
    let batchFlag = 0;
    if (record.isBatch) {
      batchFlag = 1;
    }
    let wakePendingFlag = 0;
    if (record.isWakePending) {
      wakePendingFlag = 1;
    }
    this.db.run(
      `INSERT INTO spawned_loops(
         child, parent, operation, kind, subject, is_batch, batch_json, escrow_json,
         wake_scope, wake_key, wake_event, wake_pending, deadline, state, plan_json
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.child,
        record.parent,
        record.operation,
        record.kind,
        record.subject,
        batchFlag,
        record.batchJson,
        JSON.stringify(record.escrow),
        record.wakeScope,
        record.wakeKey,
        record.wakeEvent,
        wakePendingFlag,
        record.deadline,
        record.state,
        JSON.stringify(record.plan),
      ],
    );
  }

  recordAttempt(parent: string, operation: string, isAccepted: boolean): void {
    let acceptedFlag = 0;
    if (isAccepted) {
      acceptedFlag = 1;
    }
    this.db.run("INSERT OR IGNORE INTO subprogram_attempts(parent, operation, accepted) VALUES(?,?,?)", [
      parent,
      operation,
      acceptedFlag,
    ]);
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
    const sql = `SELECT ${LOOP_SELECT_COLUMNS} FROM spawned_loops WHERE parent IN (${placeholders}) ORDER BY rowid ASC`;
    return this.db
      .query<StoredLoopRow, string[]>(sql)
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

  pendingWakes(): SpawnedLoopRecord[] {
    const sql = `SELECT ${LOOP_SELECT_COLUMNS} FROM spawned_loops WHERE state='settled' AND wake_pending=1 ORDER BY rowid ASC`;
    return this.db.query<StoredLoopRow, []>(sql).all().map(decodeRow);
  }

  markState(child: string, state: SpawnedLoopState): void {
    if (state === "settled") {
      this.db.run("UPDATE spawned_loops SET state=? WHERE child=?", [state, child]);
      return;
    }
    this.db.run("UPDATE spawned_loops SET state=?, wake_pending=0 WHERE child=?", [state, child]);
  }

  clearWakePending(child: string): void {
    this.db.run("UPDATE spawned_loops SET wake_pending=0 WHERE child=?", [child]);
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

export type { SpawnedLoopKind, SpawnedLoopRecord };
export { SpawnedLoopStore };
