import type { Batch, ReactionPlan, Ticket } from "@seatd/workflow/reactions";
import { admitClient, complete, grant, schema, withdraw } from "./batch-queue.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type State = "queued" | "active" | "withdrawing" | "settled" | "cancelled" | "quarantined";

interface Item {
  readonly id: string;
  readonly subject: string;
  readonly run: string;
  readonly state: State;
  readonly ticket?: Ticket;
  readonly disposition?: string;
}

interface BatchRecord {
  readonly id: string;
  readonly plan: ReactionPlan;
  readonly batch: Batch;
  readonly slots: readonly Item[];
}

interface Header {
  id: string;
  plan: string;
  batch: string;
}

interface Row {
  id: string;
  subject: string;
  run: string;
  state: State;
  disposition: string | null;
}

interface Transition {
  seq: number;
  run: string;
  state: State;
  disposition: string | null;
  withdrawn: number;
}

function slotOf(client: string, { service }: Batch, row: Row): Item {
  const { run, disposition, ...details } = row;
  return {
    ...details,
    run,
    ...(disposition !== null && { disposition }),
    ...(service && { ticket: { id: run, provider: service.id, revision: service.revision, client } }),
  };
}

const pending = `
  SELECT id,plan,batch FROM batches WHERE id IN (
    SELECT client FROM batch_items WHERE state NOT IN ('settled','cancelled')
  ) ORDER BY rowid`;

const outstanding = `
  SELECT batch,count(*) AS total FROM batches b JOIN batch_items i ON b.id=i.client
  WHERE provider=? AND state NOT IN ('settled','cancelled') GROUP BY b.id`;

class Batches {
  private readonly db: WorkflowStore["db"];

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(schema)).immediate();
  }

  private checkQueue({ slots, service, capacity }: Batch): void {
    if (!service) {
      return;
    }
    const clients = this.db.query<{ batch: string; total: number }, [string]>(outstanding).all(service.id);
    let demand = slots.length;
    let eligible = Math.min(slots.length, capacity);
    for (const client of clients) {
      const current: Batch = JSON.parse(client.batch);
      const binding = current.service;
      if (
        binding?.revision !== service.revision ||
        binding.capacity !== service.capacity ||
        binding.queue !== service.queue
      ) {
        throw new Error(`Conflicting service binding: ${service.id}`);
      }
      demand += client.total;
      eligible += Math.min(client.total, current.capacity);
    }
    if (demand - Math.min(eligible, service.capacity) > service.queue) {
      throw new Error(`Service queue full: ${service.id}`);
    }
  }

  admit(id: string, plan: ReactionPlan, batch: Batch): BatchRecord {
    const { db } = this;
    const header = { id, plan: JSON.stringify(plan), batch: JSON.stringify(batch) };
    return db
      .transaction(() => {
        const existing = this.header(id);
        if (existing) {
          if (existing.plan !== header.plan || existing.batch !== header.batch) {
            throw new Error(`Conflicting batch admission: ${id}`);
          }
          return this.record(existing);
        }
        this.checkQueue(batch);
        const provider = batch.service?.id ?? null;
        const slots = batch.service?.capacity ?? null;
        db.run(admitClient, [id, header.plan, header.batch, batch.capacity, provider, slots, provider]);
        for (const input of batch.slots) {
          db.run("INSERT INTO batch_items(run,client,id,subject,state) VALUES(?,?,?,?,'queued')", [
            `batch:${crypto.randomUUID()}`,
            id,
            input.id,
            input.subject,
          ]);
        }
        return this.record(header);
      })
      .immediate();
  }

  private header(id: string): Header | null {
    return this.db.query<Header, [string]>("SELECT id,plan,batch FROM batches WHERE id=?").get(id);
  }

  private record(header: Header): BatchRecord {
    const { id } = header;
    const batch: Batch = JSON.parse(header.batch);
    const rows = this.db
      .query<Row, [string]>(
        "SELECT id,subject,run,state,disposition FROM batch_items WHERE client=? ORDER BY rowid",
      )
      .all(id);
    return { id, plan: JSON.parse(header.plan), batch, slots: rows.map((row) => slotOf(id, batch, row)) };
  }

  read(id: string): BatchRecord | undefined {
    const header = this.header(id);
    if (header) {
      return this.record(header);
    }
  }

  events(id: string): Transition[] {
    return this.db
      .query<Transition, [string]>(
        "SELECT e.* FROM batch_events e JOIN batch_items i ON i.run=e.run WHERE client=? ORDER BY seq",
      )
      .all(id);
  }

  private open(): BatchRecord[] {
    return this.db
      .query<Header, []>(pending)
      .all()
      .map((header) => this.record(header));
  }

  pending(): BatchRecord[] {
    return this.db.transaction(() => this.open())();
  }

  claim(): BatchRecord[] {
    return this.db
      .transaction(() => {
        const next = this.db.query(grant);
        let granted = next.run().changes;
        while (granted > 0) {
          granted = next.run().changes;
        }
        return this.open().filter(({ slots }) =>
          slots.some(({ state }) => state === "active" || state === "withdrawing"),
        );
      })
      .immediate();
  }

  cancel(id: string, itemId?: string): void {
    this.db.run(withdraw, [id, itemId ?? null, itemId ?? null]);
  }

  dispute(run: string): void {
    this.db.run(
      "UPDATE batch_items SET state='withdrawing', disposition='uncertain' WHERE run=? AND state='active'",
      [run],
    );
  }

  finish(run: string, result: { disposition: string; isQuarantined: boolean }): void {
    const hold = Number(result.isQuarantined);
    this.db.run(complete, [result.disposition, hold, run, hold]);
  }
}

export { Batches, type BatchRecord };
