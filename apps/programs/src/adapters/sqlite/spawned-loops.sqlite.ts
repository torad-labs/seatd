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

interface StoredLoopRow extends Omit<SpawnedLoopRecord, "isBatch" | "escrow" | "isWakePending" | "plan"> {
  readonly isBatch: number;
  readonly escrowJson: string;
  readonly wakePending: number;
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

function decodeRow({
  isBatch,
  escrowJson,
  wakePending,
  planJson,
  ...unchanged
}: StoredLoopRow): SpawnedLoopRecord {
  return {
    ...unchanged,
    isBatch: isBatch !== 0,
    escrow: JSON.parse(escrowJson),
    isWakePending: wakePending !== 0,
    plan: JSON.parse(planJson),
  };
}

class SpawnedLoopStore {
  private readonly db: WorkflowStore["db"];

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(SUBPROGRAM_SCHEMA)).immediate();
  }

  register(record: SpawnedLoopRecord, options?: { readonly serviceEpoch?: number }): void {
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
        Number(record.isBatch),
        record.batchJson,
        JSON.stringify(record.escrow),
        record.wakeScope,
        record.wakeKey,
        record.wakeEvent,
        Number(record.isWakePending),
        record.deadline,
        record.state,
        JSON.stringify(record.plan),
      ],
    );
    if (options?.serviceEpoch !== undefined) {
      this.db.run("INSERT OR REPLACE INTO spawned_loop_epochs(child, service_epoch) VALUES(?,?)", [
        record.child,
        options.serviceEpoch,
      ]);
    }
  }

  recordAttempt(
    parent: string,
    operation: string,
    options: { readonly isAccepted: boolean; readonly serviceEpoch?: number },
  ): void {
    const inserted = this.db.run(
      "INSERT OR IGNORE INTO subprogram_attempts(parent, operation, accepted) VALUES(?,?,?)",
      [parent, operation, Number(options.isAccepted)],
    );
    if (inserted.changes > 0 && options.serviceEpoch !== undefined) {
      this.db.run(
        "INSERT OR REPLACE INTO subprogram_attempt_epochs(parent, operation, service_epoch) VALUES(?,?,?)",
        [parent, operation, options.serviceEpoch],
      );
    }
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
