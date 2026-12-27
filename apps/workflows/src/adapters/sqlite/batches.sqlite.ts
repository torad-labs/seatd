import type { Batch, ReactionPlan, Ticket } from "@seatd/workflow/reactions";
import { admitClient, archive, complete, grant, schema, withdraw } from "./batch-queue.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type State = "queued" | "active" | "withdrawing" | "settled" | "cancelled" | "quarantined";

interface Item {
  readonly id: string;
  readonly subject: string;
  readonly run: string;
  readonly state: State;
  readonly supersedes?: string;
  readonly ticket?: Ticket;
  readonly disposition?: string;
}

interface Replacement {
  readonly slot: string;
  readonly run: string;
  readonly supersedes: string;
}

interface BatchRecord {
  readonly replacements?: readonly Replacement[];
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
  supersedes: string | null;
}

interface Transition {
  seq: number;
  run: string;
  state: State;
  disposition: string | null;
  withdrawn: number;
}

function slotOf(client: string, { service }: Batch, row: Row): Item {
  const { run, disposition, supersedes, ...details } = row;
  return {
    ...details,
    run,
    ...(supersedes && { supersedes }),
    ...(disposition !== null && { disposition }),
    ...(service && { ticket: { id: run, provider: service.id, revision: service.revision, client } }),
  };
}

function grade(item: Item): "success" | "loss" | "invalid" | "unresolved" | "skipped" {
  if (item.state === "cancelled" && item.disposition === "early-stop") {
    return "skipped";
  }
  if (item.state !== "settled" || item.disposition === "uncertain") {
    return "unresolved";
  }
  switch (item.disposition) {
    case "success":
    case "graduated":
      return "success";
    case "failure":
    case "exhausted":
      return "loss";
    default:
      return "invalid";
  }
}

interface BatchSummary {
  readonly status: "empty" | "interrupted" | "invalid" | "insufficient" | "stopped" | "complete";
  readonly counts: {
    readonly expected: number;
    readonly success: number;
    readonly loss: number;
    readonly graded: number;
    readonly skipped: number;
    readonly invalid: number;
    readonly unresolved: number;
    readonly physical: number;
    readonly replacements: number;
  };
}

function summary({ batch, slots, replacements }: BatchRecord): BatchSummary {
  const counts = { success: 0, loss: 0, invalid: 0, skipped: 0, unresolved: 0 };
  for (const item of slots) {
    counts[grade(item)] += 1;
  }
  const expected = batch.slots.length;
  const graded = counts.success + counts.loss;
  const replaced = replacements?.length ?? 0;
  let status: BatchSummary["status"] = counts.skipped ? "stopped" : "complete";
  if (!expected) {
    status = "empty";
  } else if (counts.unresolved) {
    status = "interrupted";
  } else if (counts.invalid) {
    status = "invalid";
  } else if (counts.success < (batch.completion?.minimumSuccesses ?? 0)) {
    status = "insufficient";
  }
  return {
    status,
    counts: {
      expected,
      ...counts,
      graded,
      physical: expected - counts.skipped + replaced,
      replacements: replaced,
    },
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
        `SELECT i.id,i.subject,i.run,i.state,i.disposition,r.supersedes
         FROM batch_items i LEFT JOIN batch_replacements r ON r.run=i.run
         WHERE i.client=? AND i.id NOT LIKE ':%' ORDER BY i.rowid`,
      )
      .all(id);
    const plan: ReactionPlan = JSON.parse(header.plan);
    const slots = rows.map((row) => slotOf(id, batch, row));
    if (!batch.completion) {
      return { id, plan, batch, slots };
    }
    const replacements = this.db
      .query<Replacement, [string]>(
        "SELECT slot,run,supersedes FROM batch_replacements WHERE client=? ORDER BY rowid",
      )
      .all(id);
    const byId = new Map(slots.map((slot) => [slot.id, slot]));
    const ordered = batch.slots.map((input) => {
      const slot = byId.get(input.id);
      if (!slot || slot.subject !== input.subject) {
        throw new Error(`Missing batch head: ${input.id}`);
      }
      return slot;
    });
    return { id, plan, batch, slots: ordered, replacements };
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

  private replace(group: BatchRecord, old: Item): void {
    const limit = group.batch.completion?.maxReplacements ?? 0;
    if ((group.replacements?.length ?? 0) >= limit || !this.db.query(archive).run(old.run).changes) {
      return;
    }
    const run = `batch:${crypto.randomUUID()}`;
    this.db.run("INSERT INTO batch_items(run,client,id,subject,state) VALUES(?,?,?,?,'queued')", [
      run,
      group.id,
      old.id,
      old.subject,
    ]);
    this.db.run("INSERT INTO batch_replacements(run,supersedes,client,slot) VALUES(?,?,?,?)", [
      run,
      old.run,
      group.id,
      old.id,
    ]);
  }

  private stop(group: BatchRecord): void {
    const target = group.batch.completion?.stopAfterSuccesses;
    if (!target) {
      return;
    }
    let successes = 0;
    for (const slot of group.slots) {
      if (slot.state === "queued" && !slot.supersedes) {
        continue;
      }
      const result = grade(slot);
      if (result === "success") {
        successes += 1;
      } else if (result !== "loss") {
        return;
      }
    }
    if (successes >= target) {
      this.db.run(
        "UPDATE batch_items SET state='cancelled', disposition='early-stop' WHERE client=? AND state='queued'",
        [group.id],
      );
    }
  }

  finish(run: string, result: { disposition: string; isQuarantined: boolean; isUnissued?: boolean }): void {
    const hold = Number(result.isQuarantined);
    this.db.transaction(() => {
      const changed = this.db.query(complete).run(result.disposition, hold, run, hold, result.disposition);
      if (!changed.changes || hold) {
        return;
      }
      const header = this.db
        .query<Header, [string]>(
          `SELECT b.id,b.plan,b.batch FROM batches b JOIN batch_items i ON i.client=b.id
           WHERE i.run=? AND json_type(b.batch,'$.completion')='object'`,
        )
        .get(run);
      if (!header) {
        return;
      }
      const group = this.record(header);
      const slot = group.slots.find((item) => item.run === run);
      if (slot && result.isUnissued && slot.state === "settled" && slot.disposition === "expired") {
        this.replace(group, slot);
        return;
      }
      this.stop(group);
    }).immediate();
  }
}

export { Batches, type BatchRecord, summary };
