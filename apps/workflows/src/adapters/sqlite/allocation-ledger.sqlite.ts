import type { Database, Evidence, RecordValue, Subject } from "./allocation-evidence.sqlite.ts";
import type { SignalRule } from "./signal-rules.sqlite.ts";
import type { TapProfile } from "./tap-fields.sqlite.ts";

const schema = `
  CREATE TABLE IF NOT EXISTS allocation_views(
    view INTEGER PRIMARY KEY,run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    subscriber TEXT NOT NULL,revision INTEGER NOT NULL,seq INTEGER DEFAULT 0,notes INTEGER DEFAULT 0,
    head INTEGER DEFAULT 0,delivered INTEGER DEFAULT 0,UNIQUE(run,subscriber,revision));
  CREATE TABLE IF NOT EXISTS allocation_required(
    view INTEGER REFERENCES allocation_views(view) ON DELETE CASCADE,rule TEXT,operation TEXT,
    PRIMARY KEY(view,rule,operation));
  CREATE TABLE IF NOT EXISTS allocation_awards(
    id TEXT PRIMARY KEY,run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    basis TEXT NOT NULL,award TEXT NOT NULL,active INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS allocation_members(
    view INTEGER REFERENCES allocation_views(view) ON DELETE CASCADE,id TEXT,kind TEXT,
    disputed INTEGER,record TEXT,PRIMARY KEY(view,id,kind));
  CREATE INDEX IF NOT EXISTS allocation_disputes ON allocation_members(view,disputed);
  CREATE TABLE IF NOT EXISTS allocation_changes(
    view INTEGER REFERENCES allocation_views(view) ON DELETE CASCADE,cursor INTEGER,
    sign INTEGER,record TEXT,PRIMARY KEY(view,cursor));`;

interface Position {
  view: number;
  seq: number;
  notes: number;
  head: number;
  delivered: number;
}
interface Member {
  kind: string;
  record: string;
}

function openView(db: Database, run: string, grant: TapProfile): Position {
  const address: [string, string, number] = [run, grant.id, grant.revision];
  db.run("INSERT OR IGNORE INTO allocation_views(run,subscriber,revision) VALUES (?,?,?)", address);
  const position = db
    .query<Position, typeof address>(
      "SELECT * FROM allocation_views WHERE run=? AND subscriber=? AND revision=?",
    )
    .get(...address);
  if (!position) {
    throw new Error("Missing allocation view");
  }
  return position;
}

function identity(run: string, address: Subject): string {
  const { rule, operation, version, subject } = address;
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([run, rule, operation, version, subject]), "hex");
}

// Views deliver references to one award, not new awards. Pin the supporting evidence path as well:
// another interpretation of this channel cannot change the amount or withdraw unrelated evidence.
function claim(
  db: Database,
  scope: { run: string; id: string; rule: SignalRule },
  record: RecordValue,
): RecordValue {
  const { run, id, rule } = scope;
  const basis = JSON.stringify([rule.source, rule.kind, rule.field, rule.decision?.kind]);
  if (record.kind === "exclusion" && record.reason === "disputed") {
    db.run("UPDATE allocation_awards SET active=0 WHERE id=? AND basis=?", [id, basis]);
  }
  if (record.kind !== "allocation") {
    return record;
  }
  const award = JSON.stringify({ ...record, units: rule.units });
  db.run("INSERT OR IGNORE INTO allocation_awards VALUES (?,?,?,?,1)", [id, run, basis, award]);
  const accepted = db
    .query("SELECT 1 FROM allocation_awards WHERE id=? AND basis=? AND award=? AND active=1")
    .get(id, basis, award);
  if (!accepted) {
    return { kind: "exclusion", reason: "conflicting-award" };
  }
  return record;
}

class Ledger {
  private readonly db: Database;
  private readonly run: string;
  readonly position: Position;

  constructor(db: Database, run: string, grant: TapProfile) {
    this.db = db;
    this.run = run;
    this.position = openView(db, run, grant);
  }

  expectProof(rule: SignalRule, operation: string): void {
    if (rule.required) {
      const { view } = this.position;
      this.db.run("DELETE FROM allocation_required WHERE view=? AND rule=? AND operation=''", [
        view,
        rule.id,
      ]);
      this.db.run("INSERT INTO allocation_required VALUES (?,?,?)", [view, rule.id, operation]);
    }
  }

  private append(sign: number, record: string): void {
    this.position.head += 1;
    this.db.run("INSERT INTO allocation_changes VALUES (?,?,?,?)", [
      this.position.view,
      this.position.head,
      sign,
      record,
    ]);
  }

  private add(id: string, record: string, value: RecordValue): void {
    const disputed = Number(value.kind === "exclusion" && value.reason === "disputed");
    this.db.run("INSERT INTO allocation_members VALUES (?,?,?,?,?)", [
      this.position.view,
      id,
      value.kind,
      disputed,
      record,
    ]);
    this.append(1, record);
  }

  update(rule: SignalRule, evidence: Evidence): void {
    const { db, run } = this;
    const { view } = this.position;
    const { address, records } = evidence;
    const id = identity(run, address);
    const next = new Map<string, RecordValue>();
    for (const change of records) {
      const value = claim(db, { run, id, rule }, change);
      next.set(JSON.stringify({ id, ...address, ...value }), value);
      if (value.kind === "allocation") {
        db.run("DELETE FROM allocation_required WHERE view=? AND rule=? AND operation=?", [
          view,
          rule.id,
          address.operation,
        ]);
      }
    }
    const prior = db
      .query<Member, [number, string]>(
        "SELECT kind,record FROM allocation_members WHERE view=? AND id=? ORDER BY kind",
      )
      .all(view, id);
    for (const { kind, record } of prior) {
      if (!next.delete(record)) {
        db.run("DELETE FROM allocation_members WHERE view=? AND id=? AND kind=?", [view, id, kind]);
        this.append(-1, record);
      }
    }
    for (const [record, value] of next) {
      this.add(id, record, value);
    }
  }
}

export { Ledger, schema };
