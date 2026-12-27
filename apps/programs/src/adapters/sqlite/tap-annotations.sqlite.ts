import type { Fields } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Admission, Entry } from "../../run/reactions.types.ts";
import { issuer, resolvePath } from "./causal.sqlite.ts";
import { identifier, MAX_FIELDS, numberIn, select, type TapProfile } from "./tap-fields.sqlite.ts";
import { contradiction } from "./tap-verdict.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];

const MAX_SLOTS = 4096;
const MAX_ENCODED = 4096;
const MAX_OPERATION = 1024;
const RECORD_SIZE = 5;
const annotations = `
  CREATE TABLE IF NOT EXISTS tap_slots(
    slot INTEGER PRIMARY KEY, reservation INTEGER NOT NULL, run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    key TEXT NOT NULL, version INTEGER NOT NULL, operation TEXT NOT NULL, kind TEXT NOT NULL,
    fields TEXT NOT NULL, disputed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(run,key,version,operation,kind), UNIQUE(run,reservation));
  CREATE TABLE IF NOT EXISTS tap_changes(
    run TEXT NOT NULL, cursor INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    slot INTEGER NOT NULL REFERENCES tap_slots(slot) ON DELETE CASCADE,
    sign INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(run,cursor));
  CREATE TABLE IF NOT EXISTS tap_corrections(
    run TEXT NOT NULL, cursor INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    slot INTEGER NOT NULL REFERENCES tap_slots(slot) ON DELETE CASCADE,
    sign INTEGER NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, issuer TEXT, suite TEXT,
    PRIMARY KEY(run,cursor));
  CREATE TABLE IF NOT EXISTS tap_correction_labels(
    slot INTEGER NOT NULL REFERENCES tap_slots(slot) ON DELETE CASCADE,
    label TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(slot,label));`;

interface Slot {
  slot: number;
  fields: string;
  disputed: number;
}

interface Change {
  labels?: string | null;
  issuer?: string | null;
  suite?: string | null;
  cursor: number;
  sign: number;
  status: string;
  key: string;
  version: number;
  operation: string;
  kind: string;
  fields: string;
}

function canonical(value: JsonValue | undefined): string {
  if (!isJsonObjectValue(value) || Object.keys(value).length > MAX_FIELDS) {
    throw new Error("Expected observation fields");
  }
  const sorted = Object.keys(value).toSorted((left, right) => Number(left > right) - Number(left < right));
  for (const name of sorted) {
    identifier(name);
    const scalar = value[name];
    if (typeof scalar !== "boolean" && typeof scalar !== "string" && !Number.isFinite(scalar)) {
      throw new Error("Expected scalar observation fields");
    }
  }
  const encoded = JSON.stringify(value, sorted);
  if (encoded.length > MAX_ENCODED) {
    throw new Error("Observation too large");
  }
  return encoded;
}

// Each auxiliary change takes the next position after the current reaction cut.
// Its ordinal counts only auxiliary changes. Subtracting it recovers the journal seek key.
function ordinal(db: Database, run: string, cursor = Number.MAX_SAFE_INTEGER, linked = false): number {
  let table = "tap_changes";
  if (linked) {
    table = "tap_corrections";
  }
  const last = db
    .query<{ ordinal: number }, [string, number]>(
      `SELECT ordinal FROM ${table} WHERE run=? AND cursor<=? ORDER BY cursor DESC LIMIT 1`,
    )
    .get(run, cursor);
  return last?.ordinal ?? 0;
}

function acceptedOperation(db: Database, run: string, operation: unknown): string {
  if (typeof operation !== "string" || operation.length > MAX_OPERATION || operation.includes("\0")) {
    throw new Error("Expected operation");
  }
  const accepted = db
    .query<{ seq: number }, [string, string]>(
      `SELECT seq FROM reaction_entries WHERE run=? AND json_extract(entry, '$.input.receipt.request.operation')=?
       AND json_extract(entry, '$.input.kind')='receipt'`,
    )
    .get(run, operation);
  if (!accepted) {
    throw new Error("Operation has no accepted receipt in this run");
  }
  return operation;
}

function annotate(db: Database, run: string, revision: number, value: JsonValue | undefined): void {
  if (!isJsonObjectValue(value) || Object.keys(value).length !== RECORD_SIZE) {
    throw new Error("Expected an observation");
  }
  const address: [string, string, number, string, string] = [
    run,
    identifier(value.key),
    numberIn(value.version, 1),
    acceptedOperation(db, run, value.operation),
    identifier(value.kind),
  ];
  const fields = canonical(value.fields);
  const prior = db
    .query<Slot, typeof address>(
      "SELECT slot,fields,disputed FROM tap_slots WHERE run=? AND key=? AND version=? AND operation=? AND kind=?",
    )
    .get(...address);
  const next = ordinal(db, run) + 1;
  const cursor = revision + next;
  const conflicts = contradiction(db, address, fields);
  if (prior) {
    if (conflicts?.length === 0 || (!conflicts && (prior.disputed !== 0 || prior.fields === fields))) {
      return;
    }
    if (prior.disputed === 0) {
      dispute(db, { run, slot: prior.slot, cursor, next });
    }
    correct(db, address, { slot: prior.slot, revision }, conflicts);
    return;
  }
  // Reserve both correction positions for every admitted slot, even at capacity.
  const last = db
    .query<{ reservation: number }, [string]>(
      "SELECT reservation FROM tap_slots WHERE run=? ORDER BY reservation DESC LIMIT 1",
    )
    .get(run);
  const reservation = (last?.reservation ?? 0) + 1;
  if (reservation > MAX_SLOTS) {
    throw new Error("Observation capacity reached");
  }
  const inserted = db.run(
    "INSERT INTO tap_slots(run,key,version,operation,kind,fields,reservation) VALUES (?,?,?,?,?,?,?)",
    [...address, fields, reservation],
  );
  db.run("INSERT INTO tap_changes VALUES (?,?,?,?,1,'accepted')", [
    run,
    cursor,
    next,
    inserted.lastInsertRowid,
  ]);
  if (conflicts && conflicts.length > 0) {
    const slot = Number(inserted.lastInsertRowid);
    dispute(db, { run, slot, cursor: cursor + 1, next: next + 1 });
    correct(db, address, { slot, revision }, conflicts);
  }
}

function dispute(
  db: Database,
  { run, slot, cursor, next }: { run: string; slot: number; cursor: number; next: number },
): void {
  db.run("UPDATE tap_slots SET disputed=1 WHERE slot=?", [slot]);
  db.run("INSERT INTO tap_changes VALUES (?,?,?,?,-1,'accepted'), (?,?,?,?,1,'disputed')", [
    run,
    cursor,
    next,
    slot,
    run,
    cursor + 1,
    next + 1,
    slot,
  ]);
}

// Keep the original operation-only cursor stable for pre-existing grants.
// Only a contradiction for the exact authenticated training evidence enters
// this clock. Never copy host-supplied fields or a sealed subject to it.
function correct(
  db: Database,
  [run, key, version, operation, kind]: [string, string, number, string, string],
  { slot, revision }: { slot: number; revision: number },
  labels: readonly string[] | undefined,
): void {
  const row = db
    .query<{ entry: string; admission: string }, [string, string]>(
      `SELECT entry,admission FROM reaction_entries JOIN reaction_runs USING(run)
      WHERE run=? AND json_extract(entry,'$.input.receipt.request.operation')=?
      AND json_extract(entry,'$.input.kind')='receipt'`,
    )
    .get(run, operation);
  if (!row) {
    throw new Error("Missing applied observation");
  }
  const entry: Entry = JSON.parse(row.entry);
  const admission: Admission = JSON.parse(row.admission);
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { request, fields, outcome } = entry.input.receipt;
  if (
    !fields ||
    (fields.split !== "train" && fields.split !== "training") ||
    entry.cut.event !== outcome ||
    outcome !== kind ||
    fields.subject !== key ||
    request.inputVersion !== version
  ) {
    return;
  }
  const resolved = resolvePath(db, run, entry);
  if (resolved && "restriction" in resolved) {
    return;
  }
  const origin = resolved?.operation ?? operation;
  const owner = issuer(admission, request.action) ?? null;
  let suite: string | null = null;
  const { suite: label } = fields;
  if (typeof label === "string") {
    suite = label;
  }
  const next = ordinal(db, run, Number.MAX_SAFE_INTEGER, true) + 1;
  const cursor = revision + next;
  // The plain observation is disputed once, but later notes can contradict
  // other labels on the same channel. Keep each pair's membership immutable.
  if (labels) {
    const inserted = db.run(
      `INSERT OR IGNORE INTO tap_correction_labels(slot,label,cursor)
       SELECT ?,value,? FROM json_each(?)`,
      [slot, cursor, JSON.stringify(labels)],
    );
    if (inserted.changes === 0) {
      return;
    }
  }
  db.run(
    `INSERT INTO tap_corrections VALUES (?,?,?,?,-1,'accepted',?,?,?),
      (?,?,?,?,1,'disputed',?,?,?)`,
    [run, cursor, next, slot, origin, owner, suite, run, cursor + 1, next + 1, slot, origin, owner, suite],
  );
}

function visibleCorrection(grant: TapProfile, change: Change): boolean {
  if (!["operation", "subject", "version", "event"].every((key) => grant.fields.includes(key))) {
    return false;
  }
  return (
    !grant.channels ||
    grant.channels.some(
      (channel) =>
        channel.issuer === change.issuer && channel.suite === change.suite && channel.event === change.kind,
    )
  );
}

function changes(
  db: Database,
  run: string,
  range: { start: number; through: number },
  linked = false,
): Change[] {
  const { start: after, through } = range;
  if (linked) {
    return db
      .query<Change, [string, number, number]>(
        `SELECT cursor,sign,status,key,version,origin AS operation,kind,'{}' AS fields,issuer,suite,
          (SELECT json_group_array(label) FROM tap_correction_labels AS targets
           WHERE targets.slot=tap_corrections.slot
             AND targets.cursor=tap_corrections.cursor-(tap_corrections.sign=1)
           HAVING count(*)>0) AS labels
        FROM tap_corrections JOIN tap_slots USING(slot)
        WHERE tap_corrections.run=? AND cursor>? AND cursor<=? ORDER BY cursor`,
      )
      .all(run, after, through);
  }
  return db
    .query<Change, [string, number, number]>(
      `SELECT cursor,sign,status,key,version,operation,kind,fields FROM tap_changes JOIN tap_slots USING(slot)
       WHERE tap_changes.run=? AND cursor>? AND cursor<=? ORDER BY cursor`,
    )
    .all(run, after, through);
}

function observation(
  grant: TapProfile,
  change: Change,
): Omit<Change, "fields" | "labels"> & { fields: Fields; affectedLabels?: readonly string[] } {
  const { fields, labels, issuer: _issuer, suite: _suite, ...address } = change;
  if (grant.fields.includes("operation.decision")) {
    return {
      ...address,
      ...(grant.channels && typeof labels === "string" && { affectedLabels: JSON.parse(labels) }),
      fields: select(grant, { issuer: change.issuer ?? undefined, suite: change.suite ?? undefined }),
    };
  }
  if (change.status === "disputed") {
    return { ...address, fields: {} };
  }
  const values: Fields = JSON.parse(fields);
  const pairs = Object.entries(values).map(([key, scalar]) => [`annotation.fields.${key}`, scalar]);
  return { ...address, fields: select(grant, Object.fromEntries(pairs)) };
}

export { annotate, annotations, changes, observation, ordinal, visibleCorrection };
