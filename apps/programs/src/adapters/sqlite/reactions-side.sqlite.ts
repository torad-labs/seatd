import { compareKey } from "@seatd/program/field-schema";
import { isKeyActiveOrQueued } from "../../run/keyed.policy.ts";
import { verifyLateReceipt } from "../../run/late-receipt.policy.ts";
import type { Admission, CommitOptions, Cut, Entry, Receipt } from "../../run/reactions.types.ts";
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
  CREATE INDEX IF NOT EXISTS reaction_awakeables_run ON reaction_awakeables(run,status,deadline);`;

function receiptBytes(receipt: Receipt): string {
  const { findings, ...proof } = receipt;
  if (findings === undefined) {
    return JSON.stringify(proof);
  }
  const entries = Object.keys(findings)
    .toSorted(compareKey)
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
  if (input.kind !== "keyed" || isKeyActiveOrQueued(cut, input.scope, input.key)) {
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

function duplicateTurn(
  before: Cut,
  input: Extract<Entry["input"], { kind: "keyed" }>,
  prior?: Entry,
): boolean {
  if (input.eventId === undefined && !isKeyActiveOrQueued(before, input.scope, input.key)) {
    return (
      before.archivedReplies?.some(
        (entry) =>
          entry.eventId === undefined &&
          entry.scope === input.scope &&
          entry.key === input.key &&
          entry.event === input.event &&
          Bun.deepEquals(entry.payload, input.payload),
      ) === true
    );
  }
  if (prior?.input.kind !== "keyed") {
    return false;
  }
  if (prior.input.event !== input.event || !Bun.deepEquals(prior.input.payload, input.payload)) {
    throw new Error("Conflicting keyed event payload");
  }
  return true;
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
  if (!isKeyActiveOrQueued(cut, input.scope, input.key)) {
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

function claimedOperation(input: Entry["input"], cut: Cut): string {
  if (input.kind === "dispatch" && cut.phase === "sent" && cut.request) {
    return cut.request.operation;
  }
  if (input.kind === "claimFinalizer") {
    const entry = cut.finalizers?.find((duty) => duty.id === input.id);
    if (entry?.request) {
      return entry.request.operation;
    }
  }
  throw new Error("Service launch requires a send claim");
}

function recordServiceDispatch(
  db: WorkflowStore["db"],
  run: string,
  options: {
    readonly input: Entry["input"];
    readonly cut: Cut;
    readonly serviceLaunch: CommitOptions["serviceLaunch"];
  },
): void {
  if (options.serviceLaunch === undefined) {
    return;
  }
  db.run(
    `INSERT INTO service_dispatches(run, operation, launch) VALUES(?,?,?)
     ON CONFLICT(run, operation) DO UPDATE SET launch=excluded.launch`,
    [run, claimedOperation(options.input, options.cut), JSON.stringify(options.serviceLaunch)],
  );
}

export {
  receiptBytes,
  recordServiceDispatch,
  repeatedTurn,
  SIDE_SCHEMA,
  staleKey,
  syncSideTables,
  turnPrefix,
  verifiedInput,
};
