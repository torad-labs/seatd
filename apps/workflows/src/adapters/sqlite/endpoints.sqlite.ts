import type { ReactionPlan, Ticket } from "@seatd/workflow/reactions";
import type { Live } from "../../run/endpoint.adapter.ts";
import { Broker } from "./broker.sqlite.ts";
import type { reactions } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Journal = ReturnType<typeof reactions>;

interface Lifetime {
  run: string;
  key: string;
  plan: ReactionPlan;
  subject: string;
  started: number;
  ticket?: Ticket;
  live?: Live;
  cancelled?: true;
  settled?: true;
  fault?: string;
}

/** Durable before reserve. A restart can reconcile even an unanswered launch. */
class Endpoints {
  readonly broker: Broker;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.broker = new Broker(store.db);
    this.db.run("CREATE TABLE IF NOT EXISTS endpoints(run TEXT PRIMARY KEY, record TEXT NOT NULL)");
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
}

export { Endpoints, type Lifetime };
