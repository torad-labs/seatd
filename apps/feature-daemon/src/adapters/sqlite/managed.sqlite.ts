import type { Database } from "bun:sqlite";
import type {
  ManagedDelivery,
  ManagedStore,
  Measured,
  MeterAttempt,
  Registration,
  Reservation,
} from "../../extensions/fleet/managed.port.ts";

// In the fleet database so a claim transfer and a launch receipt share one commit.
// Consuming the last slot never erases the reservation's idempotency receipt.
const managedTables = `
CREATE TABLE IF NOT EXISTS managed (
 launch TEXT PRIMARY KEY, session TEXT NOT NULL, seat TEXT NOT NULL,
 origin TEXT UNIQUE, open INTEGER NOT NULL, body TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS managed_seat ON managed(seat) WHERE open=1;
CREATE UNIQUE INDEX IF NOT EXISTS managed_session ON managed(session) WHERE open=1;
CREATE TABLE IF NOT EXISTS managed_earlier (
 source TEXT PRIMARY KEY, launch TEXT NOT NULL, origin TEXT UNIQUE, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS earlier_launch ON managed_earlier(launch);
CREATE TABLE IF NOT EXISTS managed_deliveries (message TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS managed_work (
 source TEXT NOT NULL,generation INTEGER NOT NULL,work TEXT NOT NULL,
 launch TEXT NOT NULL,id TEXT NOT NULL,attempt INTEGER NOT NULL,
 PRIMARY KEY(source,generation,work));
CREATE INDEX IF NOT EXISTS work_launch ON managed_work(id,attempt);
CREATE TABLE IF NOT EXISTS measurements (
 source TEXT NOT NULL, measurement TEXT NOT NULL, id TEXT NOT NULL, attempt INTEGER NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(source,measurement));
CREATE TABLE IF NOT EXISTS drains (launch TEXT NOT NULL, id TEXT NOT NULL, admission TEXT NOT NULL, PRIMARY KEY(launch,id));
CREATE TABLE IF NOT EXISTS bundles (bundle TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS early_releases (owner TEXT NOT NULL, bundle TEXT NOT NULL, PRIMARY KEY(owner,bundle));
CREATE TABLE IF NOT EXISTS slots (id TEXT PRIMARY KEY,bundle TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS consume_slot AFTER INSERT ON attempts
BEGIN DELETE FROM slots WHERE id=NEW.id; END;
`;
interface Row {
  readonly body: string;
}
function record(row: Row | null): Registration | undefined {
  if (row !== null) {
    return JSON.parse(row.body);
  }
}
function canHandover(database: Database, value: Registration, id: string): boolean {
  const { launchKey } = value.request;
  const admission = value.lastAdmission ?? "";
  const bound = database
    .query<{ admission: string }, [string, string, string]>(
      "INSERT INTO drains VALUES (?,?,?) ON CONFLICT(launch,id) DO UPDATE SET id=excluded.id RETURNING admission",
    )
    .get(launchKey, id, admission);
  return bound?.admission === admission;
}

// A release which beat its reservation fences only that principal's delayed request.
function earlyReleases(database: () => Database): Pick<ManagedStore, "fenceMissing" | "isFenced"> {
  return {
    fenceMissing(owner: string, bundle: string): void {
      database()
        .query<never, [string, string]>("INSERT OR IGNORE INTO early_releases VALUES (?,?)")
        .run(owner, bundle);
    },
    isFenced: (owner: string, bundle: string) =>
      database()
        .query<{ bundle: string }, [string, string]>(
          "SELECT bundle FROM early_releases WHERE owner=? AND bundle=?",
        )
        .get(owner, bundle) !== null,
  };
}

// A delayed record is resolved through its immutable work binding, not the current seat claim.
// The caller commits this insertion and the credit to the attempt in one transaction.
function metering(database: () => Database): Pick<ManagedStore, "bindWork" | "workLaunch" | "measured"> {
  return {
    bindWork(value: Registration, task: MeterAttempt): void {
      const { generation, launchKey } = value.receipt;
      if (generation === undefined) {
        throw new Error("unregistered managed work");
      }
      database()
        .query<never, [string, number, string, string, string, number]>(
          "INSERT OR IGNORE INTO managed_work VALUES (?,?,?,?,?,?)",
        )
        .run(value.source, generation, `${task.id}:${task.attempt}`, launchKey, task.id, task.attempt);
    },
    workLaunch: (task: MeterAttempt) =>
      record(
        database()
          .query<Row, [string, number]>(
            "SELECT body FROM managed JOIN managed_work USING(launch) WHERE id=? AND attempt=? LIMIT 1",
          )
          .get(task.id, task.attempt),
      ),
    measured(source: string, reading: Measured): MeterAttempt | undefined {
      const row = database()
        .query<MeterAttempt, [string, string, string, number, string]>(
          `INSERT INTO measurements(source,measurement,id,attempt,body)
         SELECT source,?,id,attempt,? FROM managed_work WHERE source=? AND generation=? AND work=?
         ON CONFLICT DO NOTHING RETURNING id,attempt`,
        )
        .get(reading.measurementId, JSON.stringify(reading), source, reading.generation, reading.workId);
      return row ?? undefined;
    },
  };
}

function deliveries(database: () => Database): Pick<ManagedStore, "delivery" | "saveDelivery"> {
  return {
    delivery(messageId: string): ManagedDelivery | undefined {
      const row = database()
        .query<Row, [string]>("SELECT body FROM managed_deliveries WHERE message=?")
        .get(messageId);
      if (row !== null) {
        return JSON.parse(row.body);
      }
    },
    saveDelivery(row: ManagedDelivery): void {
      database()
        .query<never, [string, string]>(
          "INSERT INTO managed_deliveries VALUES (?,?) ON CONFLICT(message) DO UPDATE SET body=excluded.body",
        )
        .run(row.messageId, JSON.stringify(row));
    },
  };
}

/** Whether a launch keeps its seat and session: it runs, is not known to have ended, or is to come back. */
function isOpen({ cancelling, receipt: { status, restore } }: Registration): boolean {
  return (
    cancelling !== undefined ||
    (status !== "failed" && status !== "settled") ||
    (restore !== undefined && restore.state !== "ended")
  );
}

/** What a launch that came back was before: each lost episode as it ended, which nothing changes any more. */
function restoring(
  database: () => Database,
  launchOf: (key: string) => Registration | undefined,
): Pick<ManagedStore, "saveLaunch" | "succeed" | "earlier"> {
  function write(value: Registration): void {
    const { launchKey, session, seat, origin } = value.receipt;
    database()
      .query<never, [string, string, string, string | null, number, string]>(
        `INSERT INTO managed(launch,session,seat,origin,open,body) VALUES (?,?,?,?,?,?)
 ON CONFLICT(launch) DO UPDATE SET origin=excluded.origin,open=excluded.open,body=excluded.body`,
      )
      .run(launchKey, session, seat, origin ?? null, Number(isOpen(value)), JSON.stringify(value));
  }
  return {
    saveLaunch(value: Registration): void {
      if (value.receipt.restore === undefined) {
        write(value);
        return;
      }
      const prior = launchOf(value.receipt.launchKey);
      if (prior !== undefined && prior.source !== value.source) {
        throw new Error("a later episode of the managed launch has begun");
      }
      const ended = prior?.receipt.restore;
      if (ended?.state !== "ended") {
        write(value);
        return;
      }
      // An end is final. A step that began before it still holds the launch as it was then.
      write({ ...value, receipt: { ...value.receipt, restore: ended } });
    },
    succeed(prior: Registration, next: Registration): void {
      const { launchKey, origin } = prior.receipt;
      const body: Registration = { ...prior, receipt: { ...prior.receipt, status: "settled" } };
      database()
        .query<never, [string, string, string | null, string]>("INSERT INTO managed_earlier VALUES (?,?,?,?)")
        .run(prior.source, launchKey, origin ?? null, JSON.stringify(body));
      write(next);
    },
    earlier: (key: string) =>
      database()
        .query<Row, [string]>("SELECT body FROM managed_earlier WHERE launch=? ORDER BY rowid DESC")
        .all(key)
        .map((row: Row): Registration => JSON.parse(row.body)),
  };
}

function managedStore(database: () => Database): ManagedStore {
  const launch = (id: string): Registration | undefined =>
    record(database().query<Row, [string]>("SELECT body FROM managed WHERE launch=?").get(id));
  return {
    ...earlyReleases(database),
    ...restoring(database, launch),
    ...metering(database),
    ...deliveries(database),
    launch,
    origin: (id: string) =>
      record(
        database()
          .query<Row, [string]>(
            "SELECT body FROM managed WHERE origin=?1 UNION ALL SELECT body FROM managed_earlier WHERE origin=?1",
          )
          .get(id),
      ),
    openLaunches: () =>
      database()
        .query<Row, []>("SELECT body FROM managed WHERE open=1")
        .all()
        .map((row: Row): Registration => JSON.parse(row.body)),
    canHandover: (value: Registration, id: string) => canHandover(database(), value, id),
    bundle(id: string): Reservation | undefined {
      const row = database().query<Row, [string]>("SELECT body FROM bundles WHERE bundle=?").get(id);
      if (row !== null) {
        return JSON.parse(row.body);
      }
    },
    reserve(value: Reservation): void {
      const { bundle, ids } = value.receipt;
      database()
        .query<never, [string, string]>("INSERT INTO bundles VALUES (?,?)")
        .run(bundle, JSON.stringify(value));
      const insert = database().query<never, [string, string]>("INSERT INTO slots VALUES (?,?)");
      for (const id of ids) {
        insert.run(id, bundle);
      }
    },
    release(value: Reservation): void {
      database().query<never, [string]>("DELETE FROM slots WHERE bundle=?").run(value.receipt.bundle);
      database()
        .query<never, [string, string]>("UPDATE bundles SET body=? WHERE bundle=?")
        .run(JSON.stringify(value), value.receipt.bundle);
    },
    slot: (id: string) =>
      database().query<{ bundle: string }, [string]>("SELECT bundle FROM slots WHERE id=?").get(id)?.bundle,
    reserved: () => database().query<{ n: number }, []>("SELECT count(*) AS n FROM slots").get()?.n ?? 0,
  };
}

export { managedStore, managedTables };
