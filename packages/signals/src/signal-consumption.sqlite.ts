import type { Database } from "bun:sqlite";

/** Native producer identities, never an export's filename, label or allocation ID. */
type NativeSample = {
  readonly producer: string;
  readonly batch: string;
  readonly slot: string;
  readonly attempt: string;
} & (
  | { readonly kind: "turn"; readonly turn: string }
  | { readonly kind: "group"; readonly group: string; readonly members: readonly string[] }
);

interface UseSchedule {
  readonly publication: string;
  readonly learner: string;
  readonly recipe: string;
  readonly consumer: string;
  readonly sample: NativeSample;
  readonly uses: readonly string[];
}

interface SampleDelivery {
  readonly sample: NativeSample;
  readonly snapshot: string;
  readonly publication: string;
  readonly consumer: string;
  readonly split: string;
  readonly purpose: string;
}

interface ScheduledUse {
  readonly use: string;
  readonly operation: string;
}

interface TrainerReceipt {
  readonly operation: string;
  readonly receipt: string;
}

type Consumption =
  | { readonly status: "dispatch" | "reconcile"; readonly operation: string }
  | { readonly status: "confirmed"; readonly operation: string; readonly receipt: string };

const schema = `
  CREATE TABLE IF NOT EXISTS native_samples(
    sample TEXT PRIMARY KEY, manifest TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sample_schedules(
    schedule TEXT PRIMARY KEY, sample TEXT NOT NULL REFERENCES native_samples(sample),
    consumer TEXT NOT NULL, uses TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS scheduled_uses(
    operation TEXT PRIMARY KEY, schedule TEXT NOT NULL REFERENCES sample_schedules(schedule),
    use_id TEXT NOT NULL, delivery TEXT, receipt TEXT, UNIQUE(schedule,use_id));
  CREATE TABLE IF NOT EXISTS sample_deliveries(
    operation TEXT NOT NULL REFERENCES scheduled_uses(operation), delivery TEXT NOT NULL,
    PRIMARY KEY(operation,delivery));`;

function identifier(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error("Missing native consumption identity");
  }
  return value;
}

function distinct(identities: readonly string[]): string[] {
  if (
    !Array.isArray(identities) ||
    identities.length === 0 ||
    new Set(identities).size !== identities.length
  ) {
    throw new Error("Expected distinct, nonempty native identities");
  }
  return identities.map(identifier);
}

function nativeKey(sample: NativeSample): { key: string; manifest: string } {
  const { producer, batch, slot, attempt, kind } = sample;
  const address = [producer, batch, slot, attempt].map(identifier);
  if (kind === "turn") {
    return { key: JSON.stringify([...address, kind, identifier(sample.turn)]), manifest: "[]" };
  }
  if (kind !== "group") {
    throw new Error("Unknown native sample kind");
  }
  return {
    key: JSON.stringify([...address, kind, identifier(sample.group)]),
    manifest: JSON.stringify(distinct(sample.members)),
  };
}

interface UseRow {
  delivery: string | null;
  receipt: string | null;
}

/**
 * Owned by the external consumer. Plan from a trusted, complete native manifest
 * before delivery. Only the first claim can authorize dispatch. The trainer must
 * durably key the update by operation; a lost reply is not permission to retry.
 */
class ConsumptionLedger {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    db.transaction(() => db.run(schema)).immediate();
  }

  plan(input: UseSchedule): ScheduledUse[] {
    const { key, manifest } = nativeKey(input.sample);
    const schedule = JSON.stringify([identifier(input.learner), identifier(input.recipe), key]);
    const consumer = identifier(input.consumer);
    const uses = distinct(input.uses);
    const encoded = JSON.stringify(uses);
    const { db } = this;
    return db
      .transaction(() => {
        db.run("INSERT OR IGNORE INTO native_samples VALUES (?,?)", [key, manifest]);
        db.run("INSERT OR IGNORE INTO sample_schedules VALUES (?,?,?,?)", [schedule, key, consumer, encoded]);
        const match = db
          .query(
            `SELECT 1 FROM sample_schedules JOIN native_samples USING(sample)
         WHERE schedule=? AND manifest=? AND consumer=? AND uses=?`,
          )
          .get(schedule, manifest, consumer, encoded);
        if (!match) {
          throw new Error("Changed native manifest or consumption schedule");
        }
        const publication = identifier(input.publication);
        // A planner can run before the exporter. An ID alone never authorizes dispatch.
        db.run("INSERT OR IGNORE INTO scheduled_publications VALUES (?,?)", [schedule, publication]);
        if (
          !db
            .query("SELECT 1 FROM scheduled_publications WHERE schedule=? AND delivery=?")
            .get(schedule, publication)
        ) {
          throw new Error("Schedule does not match the approved publication");
        }
        return uses.map((use) => {
          const operation = Bun.CryptoHasher.hash("sha256", JSON.stringify([schedule, use]), "hex");
          db.run("INSERT OR IGNORE INTO scheduled_uses(operation,schedule,use_id) VALUES (?,?,?)", [
            operation,
            schedule,
            use,
          ]);
          return { use, operation };
        });
      })
      .immediate();
  }

  claim(operation: string, input: SampleDelivery): Consumption {
    if (input.split !== "train" || input.purpose !== "train") {
      throw new Error("Only authorized training deliveries are eligible for consumption");
    }
    const { key, manifest } = nativeKey(input.sample);
    const delivery = JSON.stringify([
      identifier(input.snapshot),
      identifier(input.publication),
      input.consumer,
      input.purpose,
    ]);
    const { db } = this;
    return db
      .transaction((): Consumption => {
        const row = db
          .query<UseRow, [string, string, string, string, string]>(
            `SELECT u.delivery,u.receipt FROM scheduled_uses u
         JOIN sample_schedules s USING(schedule)
         JOIN native_samples n USING(sample)
         JOIN scheduled_publications p USING(schedule)
         JOIN eligible_training_publications a ON a.delivery=p.delivery
           AND a.sample=s.sample AND a.manifest=n.manifest AND a.consumer=s.consumer
         WHERE u.operation=? AND s.sample=? AND n.manifest=? AND s.consumer=? AND p.delivery=?`,
          )
          .get(operation, key, manifest, input.consumer, input.publication);
        if (!row) {
          throw new Error("Missing acknowledged active publication for scheduled use");
        }
        db.run("INSERT OR IGNORE INTO sample_deliveries VALUES (?,?)", [operation, delivery]);
        if (row.receipt !== null) {
          return { status: "confirmed", operation, receipt: row.receipt };
        }
        if (row.delivery !== null) {
          return { status: "reconcile", operation };
        }
        db.run("UPDATE scheduled_uses SET delivery=? WHERE operation=?", [delivery, operation]);
        return { status: "dispatch", operation };
      })
      .immediate();
  }

  /** Accept only the original trainer's acknowledgement or its durable lookup result. */
  confirm(operation: string, proof: TrainerReceipt): Consumption {
    const receipt = identifier(proof.receipt);
    if (proof.operation !== operation) {
      throw new Error("Trainer operation mismatch");
    }
    const result = this.db.run(
      `UPDATE scheduled_uses SET receipt=? WHERE operation=? AND delivery IS NOT NULL
       AND (receipt IS NULL OR receipt=?)`,
      [receipt, operation, receipt],
    );
    if (result.changes !== 1) {
      throw new Error("Unknown, unclaimed or conflicting trainer receipt");
    }
    return { status: "confirmed", operation, receipt };
  }

  async reconcile(
    operation: string,
    lookup: (operation: string) => Promise<TrainerReceipt | undefined>,
  ): Promise<Consumption> {
    const row = this.db
      .query<UseRow, [string]>(
        "SELECT delivery,receipt FROM scheduled_uses WHERE operation=? AND delivery IS NOT NULL",
      )
      .get(operation);
    if (!row) {
      throw new Error("No pending trainer operation");
    }
    if (row.receipt !== null) {
      return { status: "confirmed", operation, receipt: row.receipt };
    }
    const proof = await lookup(operation);
    if (!proof) {
      return { status: "reconcile", operation };
    }
    return this.confirm(operation, proof);
  }
}

export type { Consumption, NativeSample, SampleDelivery, ScheduledUse, TrainerReceipt, UseSchedule };
export { ConsumptionLedger, nativeKey };
