import { capLaunchKey } from "../../run/cluster-order.policy.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime, Live } from "../../run/lifetime.types.ts";
import type { ServiceTicketRecord, ServiceTicketStore } from "../../run/service-pool.service.ts";
import { admittedServices } from "../../run/service-ticket.policy.ts";
import type {
  ChannelRead,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
} from "../../run/stream-observer.adapter.ts";
import { Broker } from "./broker.sqlite.ts";
import { SCHEMA } from "./endpoint-schema.sqlite.ts";
import type { reactions } from "./reactions.sqlite.ts";
import { captureStreamObservations } from "./stream-capture.sqlite.ts";
import { readCursor, writeCursor } from "./stream-cursor.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";
import {
  acquireWorkspaceLockRow,
  ensureWorkspaceLocksSchema,
  releaseWorkspaceLockRow,
  resetWorkspaceLockRow,
} from "./workspace-locks.sqlite.ts";

type Journal = ReturnType<typeof reactions>;

/** Durable before reserve. A restart can reconcile even an unanswered launch. */
class Endpoints implements StreamCursorStore, ServiceTicketStore {
  readonly broker: Broker;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.broker = new Broker(store.db);
    this.db.run(SCHEMA);
    ensureWorkspaceLocksSchema(this.db);
    if (!this.db.query("SELECT 1 FROM pragma_table_info('service_tickets') WHERE name='capacity'").get()) {
      this.db.run("ALTER TABLE service_tickets ADD COLUMN capacity INTEGER");
    }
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
              ...admittedServices(plan, bound.capLives),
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
    return readCursor(this.db, { run, capId });
  }

  pendingChannelReads(run: string, capId: string): readonly ChannelRead[] {
    return this.db
      .query<ChannelRead, [string, string]>(
        "SELECT id, channel, cursor FROM endpoint_channel_reads WHERE run=? AND cap_id=? ORDER BY cursor",
      )
      .all(run, capId);
  }

  beginChannelRead({ run, capId, read }: { run: string; capId: string; read: ChannelRead }): void {
    this.db.run("INSERT INTO endpoint_channel_reads(run, cap_id, cursor, id, channel) VALUES(?,?,?,?,?)", [
      run,
      capId,
      read.cursor,
      read.id,
      read.channel,
    ]);
  }

  finishChannelRead(id: string): void {
    this.db.run("DELETE FROM endpoint_channel_reads WHERE id=?", [id]);
  }

  saveStreamCursor(record: StreamCursorRecord): void {
    if (!record.channelReadIds?.length) {
      writeCursor(this.db, record);
      return;
    }
    this.db
      .transaction(() => {
        writeCursor(this.db, record);
      })
      .immediate();
  }

  listServiceTickets(serviceId: string): ServiceTicketRecord[] {
    return this.db
      .query<ServiceTicketRecord, [string]>(
        `SELECT service_id AS serviceId, run, ticket_id AS ticketId, revision, state, seq,capacity
         FROM service_tickets WHERE service_id=? ORDER BY seq ASC`,
      )
      .all(serviceId);
  }

  saveServiceTicket(record: ServiceTicketRecord): void {
    const { serviceId, run, ticketId, revision, state, seq, capacity } = record;
    this.db.run(
      `INSERT INTO service_tickets(service_id, run, ticket_id, revision, state, seq,capacity)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(service_id, run) DO UPDATE SET ticket_id=excluded.ticket_id, revision=excluded.revision, state=excluded.state, seq=excluded.seq,capacity=excluded.capacity`,
      [serviceId, run, ticketId, revision, state, seq, capacity],
    );
  }

  deleteServiceTicket(serviceId: string, run: string): void {
    this.db.run("DELETE FROM service_tickets WHERE service_id=? AND run=?", [serviceId, run]);
  }

  // Admission keeps the logical ticket. Claims pin a physical launch independently.
  pinServiceLaunch(run: string, operation: string, launch: string): void {
    this.db.run("INSERT INTO service_dispatches VALUES(?,?,?) ON CONFLICT(run,operation) DO NOTHING", [
      run,
      operation,
      launch,
    ]);
    if (this.serviceLaunch(run, operation) !== launch) {
      throw new Error("Service operation belongs to a retired provider");
    }
  }

  serviceLaunch(run: string, operation: string): string | undefined {
    return this.db
      .query<{ launch: string }, [string, string]>(
        "SELECT launch FROM service_dispatches WHERE run=? AND operation=?",
      )
      .get(run, operation)?.launch;
  }

  readServiceEndpoint(
    serviceId: string,
  ): { readonly key: string; readonly live: Live; readonly endpointDigest?: string } | undefined {
    const row = this.db
      .query<{ record: string }, [string]>("SELECT record FROM service_endpoints WHERE service_id=?")
      .get(serviceId);
    if (row === null) {
      return undefined;
    }
    return JSON.parse(row.record);
  }

  saveServiceEndpoint(serviceId: string, key: string, live: Live, endpointDigest?: string): void {
    this.db.run(
      "INSERT INTO service_endpoints VALUES(?,?) ON CONFLICT(service_id) DO UPDATE SET record=excluded.record",
      [serviceId, JSON.stringify({ key, live, ...(endpointDigest !== undefined && { endpointDigest }) })],
    );
  }

  deleteServiceEndpoint(serviceId: string): void {
    this.db.run("DELETE FROM service_endpoints WHERE service_id=?", [serviceId]);
  }

  acquireWorkspaceLock(environmentId: string, workspacePath: string, run: string, capId: string): void {
    acquireWorkspaceLockRow(this.db, { environmentId, workspacePath, run, capId });
  }

  releaseWorkspaceLock(environmentId: string, run: string, isClean: boolean): void {
    releaseWorkspaceLockRow(this.db, environmentId, run, isClean);
  }

  resetWorkspaceLock(environmentId: string): boolean {
    return resetWorkspaceLockRow(this.db, environmentId);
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
  ): number {
    const { observations, cursorUpdate, journal, subject, at } = options;
    if (observations.length === 0 && cursorUpdate === undefined) {
      return 0;
    }
    let stored = 0;
    this.db
      .transaction(() => {
        const firstRead = cursorUpdate?.channelReadIds?.[0];
        if (
          cursorUpdate &&
          firstRead &&
          this.pendingChannelReads(run, cursorUpdate.capId)[0]?.id !== firstRead
        ) {
          // A late batch cannot supersede a gap already committed by recovery.
          return;
        }
        const captured = captureStreamObservations(run, { observations, journal, subject, at });
        ({ stored } = captured);
        if (cursorUpdate !== undefined && (observations.length === 0 || captured.acknowledged > 0)) {
          let nextCursor = cursorUpdate.cursor;
          if (captured.acknowledged < observations.length && captured.lastStoredCursor !== undefined) {
            nextCursor = captured.lastStoredCursor;
          }
          writeCursor(this.db, {
            ...cursorUpdate,
            cursor: nextCursor,
            ...(cursorUpdate.channelReadIds && {
              channelReadIds: cursorUpdate.channelReadIds.slice(0, captured.acknowledged),
            }),
          });
        }
      })
      .immediate();
    return stored;
  }
}

export type { Lifetime } from "../../run/lifetime.types.ts";
export { Endpoints };
