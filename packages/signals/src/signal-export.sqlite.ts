import type { Database } from "bun:sqlite";
import {
  type ExportGrant,
  exportEligibility,
  type NativeSpan,
  type OutcomeGrant,
} from "./signal-export.policy.ts";
import {
  acknowledgeNative,
  linkSample,
  matchesSample,
  type NativeGrant,
  publishNative,
  revoke,
  sampleSchema,
} from "./signal-export-samples.sqlite.ts";
import type { SubscriptionAddress } from "./signals.types.ts";

const activeDelivery = `EXISTS (
  SELECT 1 FROM active_signal_allocations a
  WHERE a.view=export_deliveries.view AND a.allocation=export_deliveries.allocation)
  AND NOT EXISTS (SELECT 1 FROM signal_feed_gaps g WHERE g.view=export_deliveries.view)`;

const schema = `
  CREATE INDEX IF NOT EXISTS signal_allocation_lookup
    ON signal_members(view,json_extract(record,'$.id')) WHERE json_extract(record,'$.kind')='allocation';
  CREATE VIEW IF NOT EXISTS active_signal_allocations AS
    SELECT view,record,json_extract(record,'$.id') AS allocation
    FROM signal_members JOIN signal_awards USING(id)
    WHERE active=1 AND json_extract(record,'$.kind')='allocation';
  CREATE TABLE IF NOT EXISTS export_deliveries(
    delivery TEXT PRIMARY KEY, view INTEGER NOT NULL REFERENCES signal_subscriptions(view),
    allocation TEXT NOT NULL, consumer TEXT NOT NULL, purpose TEXT NOT NULL,
    reference TEXT NOT NULL, label TEXT NOT NULL, receipt TEXT, withdrawn INTEGER NOT NULL DEFAULT 0,
    withdrawal_receipt TEXT, UNIQUE(view,allocation,consumer,purpose));
  CREATE INDEX IF NOT EXISTS export_pending ON export_deliveries(consumer,withdrawn,withdrawal_receipt);
  CREATE TRIGGER IF NOT EXISTS export_withdraw AFTER DELETE ON signal_members
  WHEN json_extract(OLD.record,'$.kind')='allocation'
  BEGIN
    UPDATE export_deliveries SET withdrawn=1 WHERE view=OLD.view
      AND allocation=json_extract(OLD.record,'$.id');
  END;
  ${sampleSchema}
  CREATE TRIGGER IF NOT EXISTS export_gap AFTER INSERT ON signal_feed_gaps
  BEGIN
    UPDATE export_deliveries SET withdrawn=1 WHERE view=NEW.view;
    UPDATE training_publications SET revoked=1 WHERE view=NEW.view;
  END;
  UPDATE export_deliveries SET withdrawn=1 WHERE withdrawn=0 AND NOT (${activeDelivery});`;

type Publication =
  | { readonly status: "excluded"; readonly reason: string }
  | { readonly status: "pending"; readonly delivery: string; readonly reference: string }
  | { readonly status: "acknowledged"; readonly delivery: string; readonly receipt: string };

interface Delivery {
  reference: string;
  withdrawn: number;
  receipt: string | null;
}

interface Withdrawal {
  readonly delivery: string;
  readonly allocation: string;
}

interface OfflineView {
  readonly purpose: "offline";
  readonly id: string;
  readonly source: string;
  readonly rule: string;
  readonly value: number;
}

function digest(parts: readonly unknown[]): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(parts), "hex");
}

function excluded(reason: string): Publication {
  return { status: "excluded", reason };
}

function requireName(input: string): void {
  if (typeof input !== "string" || input.trim() === "" || input.includes("\0")) {
    throw new Error("Expected an export identity");
  }
}

interface Allocation {
  view: number;
  label: string;
  value: number;
}

function activeAllocation(
  db: Database,
  address: SubscriptionAddress,
  grant: ExportGrant | OutcomeGrant,
): Allocation | null {
  const { run, subscriber, revision } = address;
  const { allocation, decision, checkpoint } = grant;
  return db
    .query<Allocation, [string, string, number, string, string, string, string, string, number]>(
      `SELECT view, json_extract(record,'$.label') AS label, json_extract(record,'$.value') AS value
   FROM signal_subscriptions JOIN active_signal_allocations USING(view)
   WHERE run=? AND subscriber=? AND revision=? AND allocation=?
     AND json_extract(record,'$.recipient.mode')='model'
     AND json_extract(record,'$.recipient.id')=? AND json_extract(record,'$.recipient.checkpoint')=?
     AND json_extract(record,'$.operation')=? AND json_extract(record,'$.subject')=?
     AND json_extract(record,'$.version')=?
     AND NOT EXISTS (SELECT 1 FROM signal_feed_gaps g WHERE g.view=signal_subscriptions.view)`,
    )
    .get(
      run,
      subscriber,
      revision,
      allocation,
      decision,
      checkpoint,
      grant.operation,
      grant.subject,
      grant.version,
    );
}

function currentDelivery(db: Database, delivery: string, reference: string): Delivery | null {
  const prior = db
    .query<Delivery, [string]>("SELECT reference,withdrawn,receipt FROM export_deliveries WHERE delivery=?")
    .get(delivery);
  if (!prior || prior.reference !== reference || prior.withdrawn !== 0) {
    return null;
  }
  return prior;
}

/** The external outbox owns delivery, never optimizer use. A receiver deduplicates
 * by delivery, not by a local cursor or a transport attempt number. */
class SignalExports {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    db.transaction(() => db.run(schema)).immediate();
  }

  publishNative(address: SubscriptionAddress, grant: NativeGrant): string {
    return publishNative(this.db, address, grant);
  }

  revoke(consumer: string, delivery: string): void {
    revoke(this.db, consumer, delivery);
  }

  publish(address: SubscriptionAddress, grant: ExportGrant | OutcomeGrant, span?: NativeSpan): Publication {
    const { run, subscriber, revision } = address;
    if (run !== grant.run) {
      return excluded("foreign-run");
    }
    const { allocation, consumer, purpose } = grant;
    requireName(consumer);
    const delivery = digest([run, subscriber, revision, allocation, consumer, purpose]);
    if (grant.revoked && this.db.query("SELECT 1 FROM export_deliveries WHERE delivery=?").get(delivery)) {
      this.revoke(consumer, delivery);
    }
    const eligibility = exportEligibility(grant, span);
    if (!eligibility.eligible) {
      return excluded(eligibility.reason);
    }
    if (grant.purpose !== "outcome" && grant.sample && !matchesSample(grant.sample, span?.sample)) {
      return excluded("unverified-native-sample");
    }
    const { db } = this;
    return db
      .transaction((): Publication => {
        const member = activeAllocation(db, address, grant);
        if (!member) {
          return excluded("inactive-allocation");
        }
        if (purpose === "demonstration" && member.value <= 0) {
          return excluded("not-a-win");
        }
        const inserted = db.run(
          `INSERT OR IGNORE INTO export_deliveries
        (delivery,view,allocation,consumer,purpose,reference,label) VALUES (?,?,?,?,?,?,?)`,
          [delivery, member.view, allocation, consumer, purpose, eligibility.reference, member.label],
        );
        const prior = currentDelivery(db, delivery, eligibility.reference);
        if (!prior) {
          return excluded("superseded-delivery");
        }
        if (grant.purpose !== "outcome" && grant.sample) {
          if (
            inserted.changes === 0 &&
            !db.query("SELECT 1 FROM training_publications WHERE delivery=?").get(delivery)
          ) {
            return excluded("unbound-native-sample");
          }
          linkSample(db, {
            delivery,
            sample: grant.sample,
            consumer,
            view: member.view,
            reference: prior.reference,
            isNative: false,
          });
        }
        return publicationStatus(delivery, prior);
      })
      .immediate();
  }

  acknowledge(consumer: string, delivery: string, receipt: string): void {
    requireName(receipt);
    const result = this.db.run(
      `UPDATE export_deliveries SET receipt=? WHERE consumer=? AND delivery=?
       AND withdrawn=0 AND (receipt IS NULL OR receipt=?) AND ${activeDelivery}`,
      [receipt, consumer, delivery, receipt],
    );
    if (result.changes !== 1 && !acknowledgeNative(this.db, consumer, delivery, receipt)) {
      throw new Error("Unknown, superseded or conflicting export acknowledgement");
    }
  }

  /** A correction is queued atomically with withdrawal of the original award,
   * even if its receiver committed before acknowledging the publication. */
  withdrawals(consumer: string): Withdrawal[] {
    return this.db
      .query<Withdrawal, [string]>(
        `SELECT delivery,allocation FROM export_deliveries
       WHERE consumer=? AND withdrawn=1 AND withdrawal_receipt IS NULL ORDER BY delivery LIMIT 64`,
      )
      .all(consumer);
  }

  acknowledgeWithdrawal(consumer: string, delivery: string, receipt: string): void {
    requireName(receipt);
    const result = this.db.run(
      `UPDATE export_deliveries SET withdrawal_receipt=? WHERE consumer=? AND delivery=?
       AND withdrawn=1 AND (withdrawal_receipt IS NULL OR withdrawal_receipt=?)`,
      [receipt, consumer, delivery, receipt],
    );
    if (result.changes !== 1) {
      throw new Error("Unknown or conflicting withdrawal acknowledgement");
    }
  }

  /** Reinterpret only the published label. This produces neither an allocation
   * nor a delivery nor a native sample, and cannot be acknowledged as one. */
  offline(
    consumer: string,
    source: string,
    rule: string,
    values: Readonly<Record<string, number>>,
  ): OfflineView {
    requireName(rule);
    const row = this.db
      .query<{ label: string }, [string, string]>(
        `SELECT label FROM export_deliveries WHERE consumer=? AND delivery=?
         AND withdrawn=0 AND receipt IS NOT NULL AND ${activeDelivery}`,
      )
      .get(consumer, source);
    if (!(row && Object.hasOwn(values, row.label))) {
      throw new Error("No approved source label for offline replay");
    }
    const value = values[row.label];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("Invalid offline value");
    }
    const mapping = Object.keys(values)
      .toSorted((left, right) => Number(left > right) - Number(left < right))
      .map((key) => [key, values[key]]);
    return { purpose: "offline", id: digest(["offline", source, rule, mapping]), source, rule, value };
  }
}

function publicationStatus(delivery: string, prior: Delivery): Publication {
  if (prior.receipt !== null) {
    return { status: "acknowledged", delivery, receipt: prior.receipt };
  }
  return { status: "pending", delivery, reference: prior.reference };
}

export type { OfflineView, Publication, Withdrawal };
export { SignalExports };
