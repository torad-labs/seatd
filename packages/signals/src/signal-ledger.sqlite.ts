import type { Database } from "bun:sqlite";
import {
  claimValue,
  evaluateProfile,
  invalidatesAward,
  memberKey,
  recordId,
} from "./signal-credit.policy.ts";
import {
  type AnnotationSlot,
  awardBasis,
  awardIdentity,
  type EvaluatedEvidence,
  evaluateEvidence,
  matchRuleSubject,
  type ReceiptFact,
} from "./signal-evaluator.policy.ts";
import type {
  AnnotationTapDelta,
  SignalGap,
  SignalRecordValue,
  SignalRule,
  SignalSubscription,
  TapDelta,
} from "./signals.types.ts";

const SCHEMA: string = `
  CREATE TABLE IF NOT EXISTS signal_contracts(
    run TEXT NOT NULL,
    channel TEXT NOT NULL,
    definition TEXT NOT NULL,
    PRIMARY KEY(run, channel));
  CREATE TABLE IF NOT EXISTS signal_subscriptions(
    view INTEGER PRIMARY KEY,
    run TEXT NOT NULL,
    subscriber TEXT NOT NULL,
    revision INTEGER NOT NULL,
    config TEXT NOT NULL,
    tap_cursor INTEGER NOT NULL DEFAULT 0,
    tap_acknowledged INTEGER NOT NULL DEFAULT 0,
    head INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    UNIQUE(run, subscriber, revision));
  CREATE TABLE IF NOT EXISTS signal_feed_gaps(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    from_cursor INTEGER NOT NULL,
    through_cursor INTEGER NOT NULL,
    PRIMARY KEY(view, from_cursor, through_cursor));
  CREATE TABLE IF NOT EXISTS signal_receipts(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    seq INTEGER NOT NULL,
    action TEXT NOT NULL,
    version INTEGER NOT NULL,
    application_digest TEXT NOT NULL,
    has_raw_operation INTEGER NOT NULL,
    fields TEXT NOT NULL,
    PRIMARY KEY(view, operation));
  CREATE TABLE IF NOT EXISTS signal_annotations(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    version INTEGER NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    fields TEXT NOT NULL,
    disputed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(view, operation, version, key, kind));
  CREATE TABLE IF NOT EXISTS signal_required(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    rule TEXT NOT NULL,
    operation TEXT NOT NULL,
    PRIMARY KEY(view, rule, operation));
  CREATE TABLE IF NOT EXISTS signal_awards(
    id TEXT PRIMARY KEY,
    run TEXT NOT NULL,
    basis TEXT NOT NULL,
    award TEXT NOT NULL,
    active INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS signal_members(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    disputed INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY(view, id, kind));
  CREATE INDEX IF NOT EXISTS signal_member_awards ON signal_members(id,view);
  CREATE INDEX IF NOT EXISTS signal_disputes ON signal_members(view, disputed);
  CREATE TABLE IF NOT EXISTS signal_changes(
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view) ON DELETE CASCADE,
    cursor INTEGER NOT NULL,
    sign INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY(view, cursor));
  PRAGMA user_version = 1;`;

interface ReceiptRow {
  seq: number;
  operation: string;
  action: string;
  version: number;
  applicationDigest: string;
  hasRawOperation: number;
  fields: string;
}

interface SlotRow {
  fields: string;
  disputed: number;
}

function readReceipt(db: Database, viewId: number, operation: string): ReceiptFact | undefined {
  const row = db
    .query<ReceiptRow, [number, string]>(
      `SELECT seq,operation,action,version,application_digest AS applicationDigest,
       has_raw_operation AS hasRawOperation,fields FROM signal_receipts WHERE view=? AND operation=?`,
    )
    .get(viewId, operation);
  if (!row) {
    return undefined;
  }
  return {
    seq: row.seq,
    operation: row.operation,
    action: row.action,
    version: row.version,
    applicationDigest: row.applicationDigest,
    hasRawOperation: row.hasRawOperation !== 0,
    fields: JSON.parse(row.fields),
  };
}

function readSlot(
  db: Database,
  viewId: number,
  lookup: {
    readonly operation: string;
    readonly version: number;
    readonly key: string;
    readonly kind: string;
  },
): AnnotationSlot | undefined {
  const row = db
    .query<SlotRow, [number, string, number, string, string]>(
      "SELECT fields,disputed FROM signal_annotations WHERE view=? AND operation=? AND version=? AND key=? AND kind=?",
    )
    .get(viewId, lookup.operation, lookup.version, lookup.key, lookup.kind);
  if (!row) {
    return undefined;
  }
  return { fields: JSON.parse(row.fields), isDisputed: row.disputed !== 0 };
}

function recordAnnotation(db: Database, viewId: number, delta: AnnotationTapDelta): void {
  const existing = readSlot(db, viewId, delta);
  if (existing?.isDisputed === true) {
    return;
  }
  const isDisputed = delta.status === "disputed" || delta.sign === -1;
  let { fields } = delta;
  if (isDisputed) {
    fields = existing?.fields ?? {};
  }
  db.run(
    `INSERT OR REPLACE INTO signal_annotations(view,operation,version,key,kind,fields,disputed)
     VALUES (?,?,?,?,?,?,?)`,
    [
      viewId,
      delta.operation,
      delta.version,
      delta.key,
      delta.kind,
      JSON.stringify(fields),
      Number(isDisputed),
    ],
  );
}

function claimAward(
  db: Database,
  scope: { readonly run: string; readonly id: string; readonly rule: SignalRule; readonly award: string },
  record: SignalRecordValue,
): SignalRecordValue {
  const { run, id, rule, award } = scope;
  const basis = awardBasis(rule);
  if (record.kind !== "allocation") {
    return record;
  }
  db.run("INSERT OR IGNORE INTO signal_awards VALUES (?,?,?,?,1)", [id, run, basis, award]);
  const accepted = db
    .query("SELECT 1 FROM signal_awards WHERE id=? AND basis=? AND award=? AND active=1")
    .get(id, basis, award);
  if (!accepted) {
    return { kind: "exclusion", reason: "conflicting-award" };
  }
  return record;
}

function updateLedger(
  db: Database,
  viewId: number,
  context: {
    readonly run: string;
    readonly rule: SignalRule;
    readonly evaluated: EvaluatedEvidence;
    readonly head: number;
  },
): number {
  const { run, rule, evaluated, head } = context;
  const { address, records } = evaluated;
  const id = awardIdentity(run, address);
  const next = new Map<string, SignalRecordValue>();
  const award = claimValue(records, rule.units);
  for (const entry of records) {
    const claimed = claimAward(db, { run, id, rule, award }, entry);
    next.set(JSON.stringify({ id: recordId(id, claimed, rule), ...address, ...claimed }), claimed);
    if (claimed.kind === "allocation") {
      db.run("DELETE FROM signal_required WHERE view=? AND rule=? AND operation=?", [
        viewId,
        rule.id,
        address.operation,
      ]);
    }
  }
  if (records.some(invalidatesAward)) {
    db.run("UPDATE signal_awards SET active=0 WHERE id=? AND basis=?", [id, awardBasis(rule)]);
    // Advance each affected projection, never its independent input cursor.
    // Deleting each recipient member queues its own outbox withdrawal.
    const peers = db
      .query<{ view: number; head: number }, [string, number]>(
        `SELECT DISTINCT view,head FROM signal_members JOIN signal_subscriptions USING(view)
         JOIN signal_awards USING(id) WHERE id=? AND view<>? AND active=0
         AND json_extract(record,'$.kind')='allocation'`,
      )
      .all(id, viewId);
    for (const peer of peers) {
      const through = reconcileMembers(db, peer.view, { id, rule, head: peer.head, next: new Map(next) });
      db.run("UPDATE signal_subscriptions SET head=? WHERE view=?", [through, peer.view]);
    }
  }
  return reconcileMembers(db, viewId, { id, rule, head, next });
}

function reconcileMembers(
  db: Database,
  viewId: number,
  context: {
    readonly id: string;
    readonly rule: SignalRule;
    readonly head: number;
    readonly next: Map<string, SignalRecordValue>;
  },
): number {
  let { head } = context;
  const { id, rule, next } = context;
  const prior = db
    .query<{ kind: string; record: string }, [number, string]>(
      "SELECT kind,record FROM signal_members WHERE view=? AND id=? ORDER BY kind",
    )
    .all(viewId, id);
  for (const { kind, record } of prior) {
    if (!next.delete(record)) {
      db.run("DELETE FROM signal_members WHERE view=? AND id=? AND kind=?", [viewId, id, kind]);
      head += 1;
      db.run("INSERT INTO signal_changes VALUES (?,?,?,?)", [viewId, head, -1, record]);
    }
  }
  for (const [record, value] of next) {
    const disputed = Number(value.kind === "exclusion" && value.reason === "disputed");
    db.run("INSERT INTO signal_members VALUES (?,?,?,?,?)", [
      viewId,
      id,
      memberKey(value, rule),
      disputed,
      record,
    ]);
    head += 1;
    db.run("INSERT INTO signal_changes VALUES (?,?,?,?)", [viewId, head, 1, record]);
  }
  return head;
}

function applyProfiles(
  db: Database,
  viewId: number,
  context: { readonly subscription: SignalSubscription; readonly delta: TapDelta; readonly head: number },
): number {
  const { run, signals } = context.subscription;
  let { head } = context;
  for (const rule of signals) {
    const evaluated = evaluateProfile(rule, context.delta, {
      run,
      read: (id: string) =>
        db
          .query<{ record: string }, [number, string]>(
            "SELECT record FROM signal_members WHERE view=? AND id=?",
          )
          .all(viewId, id)
          .map(({ record }) => JSON.parse(record)),
    });
    if (evaluated) {
      head = updateLedger(db, viewId, { run, rule, evaluated, head });
    }
  }
  return head;
}

function applyReceipt(
  db: Database,
  viewId: number,
  context: {
    readonly subscription: SignalSubscription;
    readonly receipt: ReceiptFact;
    readonly note?: AnnotationTapDelta;
    readonly head: number;
  },
): number {
  let { head } = context;
  const { subscription, receipt, note } = context;
  for (const rule of subscription.signals) {
    if (!note && rule.action === receipt.action && rule.required) {
      db.run("DELETE FROM signal_required WHERE view=? AND rule=? AND operation=''", [viewId, rule.id]);
      db.run("INSERT OR IGNORE INTO signal_required VALUES (?,?,?)", [viewId, rule.id, receipt.operation]);
    }
    const subjectKey = matchRuleSubject(rule, receipt, note);
    if (subjectKey !== undefined) {
      const evaluated = evaluateEvidence(rule, receipt, {
        subjectKey,
        readSlot: (key: string, kind: string): AnnotationSlot | undefined =>
          readSlot(db, viewId, { operation: receipt.operation, version: receipt.version, key, kind }),
      });
      if (evaluated) {
        head = updateLedger(db, viewId, { run: subscription.run, rule, evaluated, head });
      }
    }
  }
  return head;
}

function collectGaps(db: Database, viewId: number, limit: number): SignalGap[] {
  const gaps: SignalGap[] = [];
  const feedGaps = db
    .query<{ fromCursor: number; throughCursor: number }, [number]>(
      "SELECT from_cursor AS fromCursor,through_cursor AS throughCursor FROM signal_feed_gaps WHERE view=? ORDER BY from_cursor",
    )
    .all(viewId);
  for (const gap of feedGaps) {
    gaps.push({ reason: "feed-gap", from: gap.fromCursor, through: gap.throughCursor });
  }
  if (db.query("SELECT 1 FROM signal_members WHERE view=? AND disputed=1 LIMIT 1").get(viewId)) {
    gaps.push({ reason: "disputed" });
  }
  const pending = db
    .query<{ rule: string; operation: string }, [number, number]>(
      "SELECT rule,operation FROM signal_required WHERE view=? ORDER BY rule,operation LIMIT ?",
    )
    .all(viewId, limit);
  for (const { rule, operation } of pending) {
    if (operation === "") {
      gaps.push({ rule, reason: "missing-application" });
    } else {
      gaps.push({ rule, operation, reason: "missing-allocation" });
    }
  }
  return gaps;
}

export { applyProfiles, applyReceipt, collectGaps, readReceipt, recordAnnotation, SCHEMA };
