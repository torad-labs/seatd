import { duplicateTurn } from "../../run/keyed.policy.ts";
import { verifyLateReceipt } from "../../run/late-receipt.policy.ts";
import type {
  Admission,
  AwakeableRecord,
  Cut,
  Entry,
  FinalizerRecord,
  Receipt,
} from "../../run/reactions.types.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const SIDE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS reaction_awakeables(
    token TEXT PRIMARY KEY,
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    port TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    scope_key TEXT,
    deadline INTEGER NOT NULL,
    status TEXT NOT NULL,
    payload TEXT);
  CREATE INDEX IF NOT EXISTS reaction_awakeables_run ON reaction_awakeables(run,status,deadline);
  CREATE TABLE IF NOT EXISTS reaction_finalizers(
    id TEXT NOT NULL,
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    action TEXT NOT NULL,
    cap TEXT,
    scope_key TEXT,
    epoch INTEGER NOT NULL,
    arguments TEXT,
    status TEXT NOT NULL,
    PRIMARY KEY(run,id));
  CREATE INDEX IF NOT EXISTS reaction_finalizers_run ON reaction_finalizers(run,status,seq);`;

function receiptBytes(receipt: Receipt): string {
  const { findings, ...proof } = receipt;
  if (findings === undefined) {
    return JSON.stringify(proof);
  }
  const entries = Object.keys(findings)
    .toSorted((left, right) => Number(left > right) - Number(left < right))
    .map((key) => [key, findings[key]]);
  return JSON.stringify({ ...proof, findings: entries });
}

function serializeNullable(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value);
}

function syncSideTables(db: WorkflowStore["db"], run: string, cut: Cut): void {
  for (const record of Object.values(cut.awakeables ?? {})) {
    db.run(
      `INSERT INTO reaction_awakeables VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(token) DO UPDATE SET status=excluded.status, payload=excluded.payload`,
      [
        record.token,
        run,
        record.port,
        record.ruleId,
        record.epoch,
        record.scopeKey ?? null,
        record.deadline,
        record.status,
        serializeNullable(record.payload),
      ],
    );
  }
  for (const entry of cut.finalizers ?? []) {
    db.run(
      `INSERT INTO reaction_finalizers VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(run,id) DO UPDATE SET status=excluded.status`,
      [
        entry.id,
        run,
        entry.seq,
        entry.action,
        entry.cap ?? null,
        entry.scopeKey ?? null,
        entry.epoch,
        serializeNullable(entry.arguments),
        entry.status,
      ],
    );
  }
}

function findAwakeableRun(db: WorkflowStore["db"], token: string): string {
  const row = db
    .query<{ run: string }, [string]>("SELECT run FROM reaction_awakeables WHERE token=?")
    .get(token);
  if (!row) {
    throw new Error(`Unknown awakeable token: ${token}`);
  }
  return row.run;
}

interface AwakeableRow {
  token: string;
  port: string;
  ruleId: string;
  epoch: number;
  scopeKey: string | null;
  deadline: number;
  status: AwakeableRecord["status"];
  payload: string | null;
}

function readAwakeables(db: WorkflowStore["db"], run: string): AwakeableRecord[] {
  return db
    .query<AwakeableRow, [string]>(
      "SELECT token,port,rule_id AS ruleId,epoch,scope_key AS scopeKey,deadline,status,payload FROM reaction_awakeables WHERE run=? ORDER BY rowid",
    )
    .all(run)
    .map((row) => ({
      token: row.token,
      port: row.port,
      ruleId: row.ruleId,
      epoch: row.epoch,
      ...(row.scopeKey !== null && { scopeKey: row.scopeKey }),
      deadline: row.deadline,
      status: row.status,
      ...(row.payload !== null && { payload: JSON.parse(row.payload) }),
    }));
}

interface FinalizerRow {
  id: string;
  seq: number;
  action: string;
  cap: string | null;
  scopeKey: string | null;
  epoch: number;
  arguments: string | null;
  status: FinalizerRecord["status"];
}

function readFinalizers(db: WorkflowStore["db"], run: string): FinalizerRecord[] {
  return db
    .query<FinalizerRow, [string]>(
      "SELECT id,seq,action,cap,scope_key AS scopeKey,epoch,arguments,status FROM reaction_finalizers WHERE run=? ORDER BY seq,rowid",
    )
    .all(run)
    .map((row) => ({
      id: row.id,
      seq: row.seq,
      action: row.action,
      ...(row.cap !== null && { cap: row.cap }),
      ...(row.scopeKey !== null && { scopeKey: row.scopeKey }),
      epoch: row.epoch,
      ...(row.arguments !== null && { arguments: JSON.parse(row.arguments) }),
      status: row.status,
    }));
}

function turnPrefix(db: WorkflowStore["db"], run: string): { turnThrough: number } | null {
  return db
    .query<{ turnThrough: number }, [string]>(
      "SELECT through AS turnThrough FROM reaction_turn_prefix WHERE run=?",
    )
    .get(run);
}

function verifiedInput(
  db: WorkflowStore["db"],
  run: string,
  { input, admission, phase }: { input: Entry["input"]; admission: Admission; phase: Cut["phase"] },
): Entry["input"] {
  if (phase === "closed" && input.kind === "receipt") {
    const sent = db
      .query<{ seq: number }, [string, string]>(
        `SELECT seq FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='dispatch'
         AND json_extract(entry,'$.cut.request.operation')=?`,
      )
      .get(run, input.receipt.request.operation);
    if (!sent) {
      throw new Error("Late receipt has no matching dispatch");
    }
    input = { kind: "lateReceipt", receipt: input.receipt, dispatch: sent.seq };
  }
  if (input.kind === "lateReceipt") {
    const dispatch = db
      .query<{ entry: string }, [string, number]>("SELECT entry FROM reaction_entries WHERE run=? AND seq=?")
      .get(run, input.dispatch);
    let prior: Entry | undefined;
    if (dispatch) {
      prior = JSON.parse(dispatch.entry);
    }
    verifyLateReceipt(admission, prior, input.receipt, turnPrefix(db, run)?.turnThrough);
  }
  return input;
}

function staleKey(db: WorkflowStore["db"], run: string, cut: Cut, input: Entry["input"]): boolean {
  if (input.kind !== "keyed" || cut.keyedScopes?.[input.scope]?.activeKey === input.key) {
    return false;
  }
  return (
    db
      .query(
        `SELECT 1 FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
      AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=? LIMIT 1`,
      )
      .get(run, input.scope, input.key) !== null
  );
}

function repeatedTurn(
  db: WorkflowStore["db"],
  run: string,
  { cut, input }: { cut: Cut; input: Extract<Entry["input"], { kind: "keyed" }> },
): boolean {
  if (input.eventId !== undefined) {
    const prior = db
      .query<{ entry: string }, [string, string, string, string]>(
        `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
           AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=?
           AND json_extract(entry,'$.input.eventId')=? ORDER BY seq LIMIT 1`,
      )
      .get(run, input.scope, input.key, input.eventId);
    if (!prior) {
      return duplicateTurn(cut, input);
    }
    return duplicateTurn(cut, input, JSON.parse(prior.entry));
  }
  if (cut.keyedScopes?.[input.scope]?.activeKey !== input.key) {
    // The first stale arrival is diagnostic. An identical later one is not,
    // even after another archive record displaced it from the live window.
    const prior = db
      .query<{ entry: string }, [string, string, string, string]>(
        `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
       AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=?
       AND json_extract(entry,'$.input.event')=? AND json_extract(entry,'$.input.eventId') IS NULL
       AND json_extract(entry,'$.cut.archivedReplies[#-1].seq')=seq`,
      )
      .iterate(run, input.scope, input.key, input.event);
    for (const row of prior) {
      const archived: Entry = JSON.parse(row.entry);
      if (duplicateTurn(archived.cut, input)) {
        return true;
      }
    }
    return false;
  }
  const prior = db
    .query<{ entry: string }, [string, string, string, string]>(
      `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
         AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=?
         AND json_extract(entry,'$.input.event')=? AND json_extract(entry,'$.input.eventId') IS NULL ORDER BY seq LIMIT 1`,
    )
    .get(run, input.scope, input.key, input.event);
  if (!prior) {
    return false;
  }
  return duplicateTurn(cut, input, JSON.parse(prior.entry));
}

export {
  findAwakeableRun,
  readAwakeables,
  readFinalizers,
  receiptBytes,
  repeatedTurn,
  SIDE_SCHEMA,
  staleKey,
  syncSideTables,
  turnPrefix,
  verifiedInput,
};
