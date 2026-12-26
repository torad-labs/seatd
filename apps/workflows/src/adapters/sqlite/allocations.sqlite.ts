import type { Entry, Receipt } from "../../run/reactions.types.ts";
import { type Database, evidence, type RecordValue, type Subject } from "./allocation-evidence.sqlite.ts";
import { Ledger, schema } from "./allocation-ledger.sqlite.ts";
import type { SignalRule } from "./signal-rules.sqlite.ts";
import { numberIn, type TapProfile } from "./tap-fields.sqlite.ts";

const BATCH = 64;
const MAX_PAGE = 64;
type Proof = Entry & { input: { kind: "receipt"; receipt: Receipt } };
type Change = Subject & RecordValue & { cursor: number; sign: number; id: string };
interface Gap {
  reason: string;
  operation?: string;
  rule?: string;
  through?: number;
}
interface Page extends Record<"ready", boolean> {
  through: number;
  head: number;
  changes: Change[];
  gaps: Gap[];
}
interface Note {
  seq: number;
  cursor: number;
  version: number;
  operation: string;
  kind: string;
  key: string;
}
interface Source {
  run: string;
  grant: TapProfile;
  ledger: Ledger;
}

function proof(row: { entry: string }): Proof | undefined {
  const { input, ...entry }: Entry = JSON.parse(row.entry);
  if (input.kind === "receipt") {
    return { ...entry, input };
  }
  return undefined;
}

function subject(rule: SignalRule, receipt: Receipt, note?: Note): string | undefined {
  if (rule.action !== receipt.request.action) {
    return undefined;
  }
  if (note && note.version !== receipt.request.inputVersion) {
    return undefined;
  }
  if (rule.source === "receipt") {
    const key = `app:${Bun.CryptoHasher.hash("sha256", JSON.stringify(receipt.application), "hex")}`;
    if (!note || (note.kind === rule.decision?.kind && note.key === key)) {
      return key;
    }
  } else if (note && (note.kind === rule.kind || note.kind === rule.decision?.kind)) {
    return note.key;
  }
  return undefined;
}

function apply(db: Database, source: Source, entry: Proof, note?: Note): void {
  const { grant, ledger } = source;
  const { receipt } = entry.input;
  for (const rule of grant.signals ?? []) {
    if (!note && rule.action === receipt.request.action) {
      ledger.expectProof(rule, receipt.request.operation);
    }
    const key = subject(rule, receipt, note);
    if (key !== undefined) {
      const result = evidence(db, grant, entry, { key, rule });
      if (result) {
        ledger.update(rule, result);
      }
    }
  }
}

function applications(db: Database, source: Source): boolean {
  const { run, ledger, grant } = source;
  const { position } = ledger;
  if (position.seq === 0) {
    for (const rule of grant.signals ?? []) {
      if (rule.required) {
        db.run("INSERT OR IGNORE INTO allocation_required VALUES (?,?,'')", [position.view, rule.id]);
      }
    }
  }
  const rows = db
    .query<{ seq: number; entry: string }, [string, number, number]>(
      "SELECT seq,entry FROM reaction_entries WHERE run=? AND seq>? ORDER BY seq LIMIT ?",
    )
    .all(run, position.seq, BATCH + 1);
  for (const row of rows.slice(0, BATCH)) {
    const entry = proof(row);
    if (entry) {
      apply(db, source, entry);
    }
    position.seq = row.seq;
  }
  return rows.length > BATCH;
}

// Each changed slot dirties only its own join. Read current status even when processing a delayed
// notification: a disputed slot must never transiently earn credit while the reader catches up.
function annotations(db: Database, source: Source): boolean {
  const { run, ledger } = source;
  const { position } = ledger;
  const notes = db
    .query<Note, [string, number, number]>(
      `SELECT cursor,version,operation,kind,key,cursor-ordinal AS seq FROM tap_changes JOIN tap_slots USING(slot)
       WHERE tap_changes.run=? AND cursor>? ORDER BY cursor LIMIT ?`,
    )
    .all(run, position.notes, BATCH + 1);
  for (const note of notes.slice(0, BATCH)) {
    if (note.seq > position.seq) {
      return true;
    }
    const row = db
      .query<{ entry: string }, [string, string]>(
        `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry, '$.input.receipt.request.operation')=?
         AND json_extract(entry, '$.input.kind')='receipt'`,
      )
      .get(run, note.operation);
    if (!row) {
      throw new Error("Missing accepted operation");
    }
    const entry = proof(row);
    if (entry) {
      apply(db, source, entry, note);
    }
    position.notes = note.cursor;
  }
  return notes.length > BATCH;
}

function missing(db: Database, view: number, limit: number): Gap[] {
  const gaps: Gap[] = [];
  if (db.query("SELECT 1 FROM allocation_members WHERE view=? AND disputed=1 LIMIT 1").get(view)) {
    gaps.push({ reason: "disputed" });
  }
  const rows = db
    .query<{ rule: string; operation: string }, [number, number]>(
      "SELECT rule,operation FROM allocation_required WHERE view=? ORDER BY rule,operation LIMIT ?",
    )
    .all(view, limit);
  for (const { rule, operation } of rows) {
    if (operation === "") {
      gaps.push({ rule, reason: "missing-application" });
    } else {
      gaps.push({ rule, operation, reason: "missing-allocation" });
    }
  }
  return gaps;
}

function projectOperations(grant: TapProfile, page: Page): Page {
  if (!grant.fields.includes("operation")) {
    for (const entry of [...page.gaps, ...page.changes]) {
      if (entry.operation !== undefined) {
        entry.operation = Bun.CryptoHasher.hash("sha256", entry.operation, "hex");
      }
    }
  }
  return page;
}

class Allocations {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    db.run(schema);
  }

  /** Called in the active grant's transaction. The source frontier and delta log commit together. */
  page(run: string, grant: TapProfile, range: { after: number; limit: number }): Page {
    const { db } = this;
    const ledger = new Ledger(db, run, grant);
    const source = { run, grant, ledger };
    const after = numberIn(range.after, 0, ledger.position.delivered);
    const limit = numberIn(range.limit, 1, MAX_PAGE);
    const work = applications(db, source);
    const notes = annotations(db, source);
    const { view, seq, head, delivered } = ledger.position;
    const gaps = missing(db, view, limit);
    if (work || notes) {
      gaps.push({ reason: "catching-up" });
    }
    const ready = gaps.length === 0;
    const unsupported = db
      .query<{ rule: string; operation: string }, [number, number]>(
        `SELECT json_extract(record,'$.rule') AS rule,json_extract(record,'$.operation') AS operation FROM allocation_members WHERE view=? AND kind='exclusion' AND json_extract(record,'$.reason')='unsupported-evidence' ORDER BY id LIMIT ?`,
      )
      .all(view, limit);
    for (const gap of unsupported) {
      gaps.push({ ...gap, reason: "unsupported-evidence" });
    }
    const start = Math.max(after, head - grant.retention);
    if (start > after) {
      gaps.push({ reason: "expired", through: start });
    }
    const through = Math.min(head, start + limit);
    db.run("UPDATE allocation_views SET seq=?,notes=?,head=?,delivered=? WHERE view=?", [
      seq,
      ledger.position.notes,
      head,
      Math.max(delivered, through),
      view,
    ]);
    db.run("DELETE FROM allocation_changes WHERE view=? AND cursor<=?", [view, head - grant.retention]);
    const rows = db
      .query<{ cursor: number; sign: number; record: string }, [number, number, number]>(
        "SELECT * FROM allocation_changes WHERE view=? AND cursor>? AND cursor<=? ORDER BY cursor",
      )
      .all(view, start, through);
    const changes = rows.map(({ cursor, sign, record }) => ({ cursor, sign, ...JSON.parse(record) }));
    return projectOperations(grant, { through, head, changes, ready, gaps });
  }
}

export { Allocations };
