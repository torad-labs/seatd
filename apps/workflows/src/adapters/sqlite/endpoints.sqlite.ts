import { capLaunchKey } from "../../run/cluster-order.policy.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime, Live } from "../../run/lifetime.types.ts";
import type { ServiceTicketRecord, ServiceTicketStore } from "../../run/service-pool.service.ts";
import type {
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
} from "../../run/stream-observer.adapter.ts";
import { Broker } from "./broker.sqlite.ts";
import type { reactions } from "./reactions.sqlite.ts";
import { captureStreamObservations } from "./stream-capture.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Journal = ReturnType<typeof reactions>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS endpoints(run TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS endpoint_stream_cursors(
  run TEXT NOT NULL,
  cap_id TEXT NOT NULL,
  source TEXT NOT NULL,
  watch TEXT,
  cursor INTEGER NOT NULL,
  PRIMARY KEY(run, cap_id)
);
CREATE TABLE IF NOT EXISTS service_tickets(
  service_id TEXT NOT NULL,
  run TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(service_id, run)
);
CREATE TABLE IF NOT EXISTS service_endpoints(
  service_id TEXT PRIMARY KEY,
  record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_locks(
  environment_id TEXT PRIMARY KEY,
  run TEXT NOT NULL,
  cap_id TEXT NOT NULL,
  state TEXT NOT NULL
);
`;

/** Durable before reserve. A restart can reconcile even an unanswered launch. */
class Endpoints implements StreamCursorStore, ServiceTicketStore {
  readonly broker: Broker;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.broker = new Broker(store.db);
    this.db.run(SCHEMA);
  }

  read(run: string): Lifetime | undefined {
    const row = this.db
      .query<{ record: string }, [string]>("SELECT record FROM endpoints WHERE run=?")
      .get(run);
    if (row) {
      return JSON.parse(row.record);
    }
  }

  pending(): Lifetime[] {
    return this.db
      .query<{ record: string }, []>(
        "SELECT record FROM endpoints WHERE json_extract(record,'$.settled') IS NULL",
      )
      .all()
      .map(({ record }): Lifetime => JSON.parse(record));
  }

  bind(row: Lifetime, live: Live, journal: Journal): void {
    const { run, key, plan, subject, started } = row;
    this.db
      .transaction(() => {
        journal.admit(
          {
            run,
            binding: live.binding,
            principal: "host",
            launchKey: key,
            plan,
            objective: plan.objective,
            input: subject,
            version: 1,
            ...(row.ticket && { ticket: row.ticket }),
          },
          started,
        );
        this.save({ ...row, live });
      })
      .immediate();
  }

  bindCluster(
    row: Lifetime,
    bound: {
      readonly primary: Live;
      readonly capLives: Readonly<Record<string, CapabilityLive>>;
      readonly leaseBindings: Readonly<Record<string, LeaseFenceRecord>>;
    },
    journal: Journal,
  ): Lifetime {
    const { run, key, plan, subject, started } = row;
    const updated: Lifetime = {
      ...row,
      live: bound.primary,
      capLives: bound.capLives,
      ...(Object.keys(bound.leaseBindings).length > 0 && { leaseBindings: bound.leaseBindings }),
      activeEpoch: row.activeEpoch ?? 1,
    };
    this.db
      .transaction(() => {
        if (!journal.list().includes(run)) {
          journal.admit(
            {
              run,
              binding: bound.primary.binding,
              principal: "host",
              launchKey: key,
              plan,
              objective: plan.objective,
              input: subject,
              version: 1,
              ...(row.ticket && { ticket: row.ticket }),
            },
            started,
          );
        }
        this.save(updated);
      })
      .immediate();
    return updated;
  }

  cancel(row: Lifetime, journal: Journal): Lifetime {
    const cancelled: Lifetime = { ...row, cancelled: true };
    this.db
      .transaction(() => {
        if (row.live && journal.read(row.run).cut.phase !== "closed") {
          journal.capture(row.run, {
            input: { kind: "invalidate", reason: "cancelled", version: 1 },
            at: Date.now(),
          });
        }
        if (row.plan.endpoint?.confinement) {
          this.broker.revoke(row.key);
        }
        for (const cap of row.plan.caps ?? []) {
          if (cap.kind !== "service" && cap.kind !== "daemon-stream" && cap.endpoint.confinement) {
            this.broker.revoke(capLaunchKey(row.key, cap.id));
          }
        }
        this.save(cancelled);
      })
      .immediate();
    return cancelled;
  }

  save(row: Lifetime): void {
    this.db.run("INSERT INTO endpoints VALUES(?,?) ON CONFLICT(run) DO UPDATE SET record=excluded.record", [
      row.run,
      JSON.stringify(row),
    ]);
  }

  readStreamCursor(run: string, capId: string): StreamCursorRecord | undefined {
    const row = this.db
      .query<{ source: string; watch: string | null; cursor: number }, [string, string]>(
        "SELECT source, watch, cursor FROM endpoint_stream_cursors WHERE run=? AND cap_id=?",
      )
      .get(run, capId);
    if (row === null) {
      return undefined;
    }
    return {
      run,
      capId,
      source: row.source,
      ...(row.watch !== null && { watch: row.watch }),
      cursor: row.cursor,
    };
  }

  saveStreamCursor(record: StreamCursorRecord): void {
    this.db.run(
      `INSERT INTO endpoint_stream_cursors(run, cap_id, source, watch, cursor)
       VALUES(?,?,?,?,?)
       ON CONFLICT(run, cap_id) DO UPDATE SET source=excluded.source, watch=excluded.watch, cursor=excluded.cursor`,
      [record.run, record.capId, record.source, record.watch ?? null, record.cursor],
    );
  }

  listServiceTickets(serviceId: string): ServiceTicketRecord[] {
    return this.db
      .query<ServiceTicketRecord, [string]>(
        `SELECT service_id AS serviceId, run, ticket_id AS ticketId, revision, state, seq
         FROM service_tickets WHERE service_id=? ORDER BY seq ASC`,
      )
      .all(serviceId);
  }

  saveServiceTicket(record: ServiceTicketRecord): void {
    this.db.run(
      `INSERT INTO service_tickets(service_id, run, ticket_id, revision, state, seq)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(service_id, run) DO UPDATE SET ticket_id=excluded.ticket_id, revision=excluded.revision, state=excluded.state, seq=excluded.seq`,
      [record.serviceId, record.run, record.ticketId, record.revision, record.state, record.seq],
    );
  }

  deleteServiceTicket(serviceId: string, run: string): void {
    this.db.run("DELETE FROM service_tickets WHERE service_id=? AND run=?", [serviceId, run]);
  }

  readServiceEndpoint(serviceId: string): { readonly key: string; readonly live: Live } | undefined {
    const row = this.db
      .query<{ record: string }, [string]>("SELECT record FROM service_endpoints WHERE service_id=?")
      .get(serviceId);
    if (row === null) {
      return undefined;
    }
    return JSON.parse(row.record);
  }

  saveServiceEndpoint(serviceId: string, key: string, live: Live): void {
    this.db.run(
      "INSERT INTO service_endpoints VALUES(?,?) ON CONFLICT(service_id) DO UPDATE SET record=excluded.record",
      [serviceId, JSON.stringify({ key, live })],
    );
  }

  deleteServiceEndpoint(serviceId: string): void {
    this.db.run("DELETE FROM service_endpoints WHERE service_id=?", [serviceId]);
  }

  acquireWorkspaceLock(environmentId: string, run: string, capId: string): void {
    this.db
      .transaction(() => {
        const existing = this.db
          .query<{ run: string; capId: string; state: string }, [string]>(
            "SELECT run, cap_id AS capId, state FROM workspace_locks WHERE environment_id=?",
          )
          .get(environmentId);
        if (existing !== null) {
          if (existing.state === "quarantined") {
            throw new Error(`Exclusive workspace ${environmentId} is quarantined and requires reset`);
          }
          if (existing.run !== run || existing.capId !== capId) {
            throw new Error(`Exclusive workspace ${environmentId} is already locked by run ${existing.run}`);
          }
          return;
        }
        this.db.run("INSERT INTO workspace_locks(environment_id, run, cap_id, state) VALUES(?,?,?,?)", [
          environmentId,
          run,
          capId,
          "locked",
        ]);
      })
      .immediate();
  }

  releaseWorkspaceLock(environmentId: string, run: string, isClean: boolean): void {
    this.db
      .transaction(() => {
        if (isClean) {
          this.db.run("DELETE FROM workspace_locks WHERE environment_id=? AND run=?", [environmentId, run]);
        } else {
          this.db.run("UPDATE workspace_locks SET state='quarantined' WHERE environment_id=? AND run=?", [
            environmentId,
            run,
          ]);
        }
      })
      .immediate();
  }

  commitStreamBatch(
    run: string,
    options: {
      readonly observations: readonly StreamObservation[];
      readonly cursorUpdate?: StreamCursorRecord;
      readonly journal: Journal;
      readonly subject: string;
      readonly at: number;
    },
  ): void {
    const { observations, cursorUpdate, journal, subject, at } = options;
    if (observations.length === 0 && cursorUpdate === undefined) {
      return;
    }
    this.db
      .transaction(() => {
        captureStreamObservations(run, { observations, journal, subject, at });
        if (cursorUpdate !== undefined) {
          this.saveStreamCursor(cursorUpdate);
        }
      })
      .immediate();
  }
}

export type { Lifetime } from "../../run/lifetime.types.ts";
export { Endpoints };
