import type { Database } from "bun:sqlite";
import { type NativeSample, nativeKey } from "./signal-consumption.sqlite.ts";
import type { SubscriptionAddress } from "./signals.types.ts";

/** A trusted native reader may publish a complete sample without any reward.
 * The approved view is a subscription, not a label supplied by the trainer. */
interface NativeGrant extends Readonly<Record<"revoked", boolean>> {
  readonly sample: NativeSample;
  readonly consumer: string;
  readonly reference: string;
  readonly split: string;
  readonly purpose: "train";
}

const sampleSchema = `
  CREATE TABLE IF NOT EXISTS training_publications(
    delivery TEXT PRIMARY KEY, sample TEXT NOT NULL, manifest TEXT NOT NULL,
    view INTEGER NOT NULL REFERENCES signal_subscriptions(view), consumer TEXT NOT NULL,
    reference TEXT NOT NULL, native INTEGER NOT NULL,
    receipt TEXT, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS scheduled_publications(
    schedule TEXT PRIMARY KEY REFERENCES sample_schedules(schedule),
    delivery TEXT NOT NULL);
  CREATE VIEW IF NOT EXISTS eligible_training_publications AS
    SELECT p.delivery,p.sample,p.manifest,p.consumer FROM training_publications p
    WHERE p.revoked=0 AND NOT EXISTS (SELECT 1 FROM signal_feed_gaps g WHERE g.view=p.view)
    AND ((p.native=1 AND p.receipt IS NOT NULL) OR (p.native=0 AND EXISTS (
      SELECT 1 FROM export_deliveries d JOIN active_signal_allocations a USING(view,allocation)
      WHERE d.delivery=p.delivery AND d.view=p.view AND d.consumer=p.consumer
        AND d.reference=p.reference AND d.withdrawn=0 AND d.receipt IS NOT NULL
        AND d.purpose IN ('demonstration','on-policy'))));`;

interface SampleLink {
  readonly delivery: string;
  readonly sample: NativeSample;
  readonly consumer: string;
  readonly view: number;
  readonly reference: string;
  readonly isNative: boolean;
}

function matchesSample(approved: NativeSample, captured: NativeSample | undefined): boolean {
  if (!captured) {
    return false;
  }
  const expected = nativeKey(approved);
  const actual = nativeKey(captured);
  return expected.key === actual.key && expected.manifest === actual.manifest;
}

function linkSample(db: Database, link: SampleLink): void {
  const { delivery, sample, consumer, view, reference, isNative } = link;
  const { key, manifest } = nativeKey(sample);
  const pins = [delivery, key, manifest, view, consumer, reference, Number(isNative)] as const;
  db.run(
    `INSERT OR IGNORE INTO training_publications
    (delivery,sample,manifest,view,consumer,reference,native) VALUES (?,?,?,?,?,?,?)`,
    [...pins],
  );
  if (
    !db
      .query(`SELECT 1 FROM training_publications WHERE delivery=? AND sample=? AND manifest=?
      AND view=? AND consumer=? AND reference=? AND native=? AND revoked=0`)
      .get(...pins)
  ) {
    throw new Error("Revoked or changed training publication");
  }
}

function publishNative(db: Database, address: SubscriptionAddress, grant: NativeGrant): string {
  const { run, subscriber, revision } = address;
  const { consumer, reference, sample } = grant;
  const { key } = nativeKey(sample);
  const delivery = Bun.CryptoHasher.hash(
    "sha256",
    JSON.stringify(["native", run, subscriber, revision, key, consumer, grant.purpose]),
    "hex",
  );
  if (grant.revoked && db.query("SELECT 1 FROM training_publications WHERE delivery=?").get(delivery)) {
    revoke(db, consumer, delivery);
  }
  if (
    grant.revoked !== false ||
    grant.split !== "train" ||
    grant.purpose !== "train" ||
    consumer.trim() === "" ||
    reference.trim() === ""
  ) {
    throw new Error("Unauthorized native delivery");
  }
  return db
    .transaction(() => {
      const row = db
        .query<{ view: number }, [string, string, number]>(
          `SELECT view FROM signal_subscriptions s WHERE run=? AND subscriber=? AND revision=?
       AND json_array_length(config,'$.signals')=0
       AND NOT EXISTS (SELECT 1 FROM signal_feed_gaps g WHERE g.view=s.view)`,
        )
        .get(run, subscriber, revision);
      if (!row) {
        throw new Error("A native delivery needs its own complete, reward-free subscription");
      }
      linkSample(db, { delivery, sample, consumer, view: row.view, reference, isNative: true });
      return delivery;
    })
    .immediate();
}

function acknowledgeNative(db: Database, consumer: string, delivery: string, receipt: string): boolean {
  const result = db.run(
    `UPDATE training_publications SET receipt=? WHERE delivery=? AND consumer=? AND native=1
     AND revoked=0 AND (receipt IS NULL OR receipt=?)
     AND NOT EXISTS (SELECT 1 FROM signal_feed_gaps g WHERE g.view=training_publications.view)`,
    [receipt, delivery, consumer, receipt],
  );
  return result.changes === 1;
}

function revoke(db: Database, consumer: string, delivery: string): void {
  db.transaction(() => {
    const native = db.run("UPDATE training_publications SET revoked=1 WHERE consumer=? AND delivery=?", [
      consumer,
      delivery,
    ]);
    const award = db.run("UPDATE export_deliveries SET withdrawn=1 WHERE consumer=? AND delivery=?", [
      consumer,
      delivery,
    ]);
    if (native.changes + award.changes === 0) {
      throw new Error("Unknown or foreign publication");
    }
  }).immediate();
}

export type { NativeGrant };
export { acknowledgeNative, linkSample, matchesSample, publishNative, revoke, sampleSchema };
