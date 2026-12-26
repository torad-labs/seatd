import type { ReactionPlan } from "@seatd/workflow/reactions";
import { admit, checkTime, type Reservation, remaining, waiting } from "./link-escrow.sqlite.ts";
import { authorize, decode, type Final, type Link, open, type Row, schema } from "./link-state.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface LinkCommand {
  action: string;
  id: string;
  port: string;
  trigger: string;
  revision?: number;
  child?: ReactionPlan;
  epoch?: number;
}

function fingerprint({ port, trigger, revision, child }: LinkCommand): string {
  return Bun.SHA256.hash(JSON.stringify({ port, trigger, revision, child }), "hex");
}

function named(key: string): boolean {
  return typeof key === "string" && key.trim().length > 0 && !key.includes("\0");
}

class Links {
  private readonly db: WorkflowStore["db"];
  private readonly journal: ReturnType<typeof reactions>;

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.journal = reactions(store);
    this.db.transaction(() => this.db.run(schema)).immediate();
  }

  read(id: string, port: string): Link | undefined {
    const row = this.db
      .query<Row, [string, string]>("SELECT * FROM extension_links WHERE id=? AND port=?")
      .get(id, port);
    if (row) {
      return decode(row);
    }
  }

  list(id: string): Link[] {
    return this.db
      .query<Row, [string]>("SELECT * FROM extension_links WHERE id=? ORDER BY rowid")
      .all(id)
      .map(decode);
  }

  parent(child: string): Link | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM extension_links WHERE child=?").get(child);
    if (row) {
      return decode(row);
    }
  }

  pending(): Link[] {
    return this.db
      .query<Row, []>(`SELECT * FROM extension_links WHERE ${open} ORDER BY rowid`)
      .all()
      .map(decode);
  }

  private ancestors(run: string): number {
    let deadline = Number.MAX_SAFE_INTEGER;
    let child = run;
    while (child.startsWith("child:")) {
      const row = this.db.query<Row, [string]>("SELECT * FROM extension_links WHERE child=?").get(child);
      if (row?.state !== "running") {
        throw new Error("Inactive ancestor attachment");
      }
      const link = decode(row);
      const { cut } = this.journal.read(link.id);
      waiting(cut, link.port);
      if (Date.now() >= link.deadline) {
        throw new Error("Ancestor attachment expired");
      }
      deadline = Math.min(deadline, link.deadline);
      child = link.id;
    }
    return deadline;
  }

  private register(command: LinkCommand, reservation: Reservation, fingerprintKey: string): Link {
    const { id, port, trigger } = command;
    const child = `child:${crypto.randomUUID()}`;
    const digest = Bun.SHA256.hash(JSON.stringify(reservation.plan), "hex");
    const pin = { id, port, trigger, child, digest, ...reservation };
    this.db.run("INSERT INTO extension_attempts VALUES(?,?,1)", [id, fingerprintKey]);
    this.db.run("INSERT INTO extension_links VALUES(?,?,?,?,'host',1,'attached')", [
      id,
      port,
      child,
      JSON.stringify(pin),
    ]);
    return { ...pin, owner: "host", epoch: 1, state: "attached" };
  }

  private attach(command: LinkCommand, prior: Link | undefined): Link | Error {
    const { id } = command;
    const key = fingerprint(command);
    const existing = this.db
      .query<{ accepted: number }, [string, string]>(
        "SELECT accepted FROM extension_attempts WHERE id=? AND fingerprint=?",
      )
      .get(id, key);
    if (existing?.accepted && prior) {
      return prior;
    }
    if (existing) {
      throw new Error("Attachment proposal previously refused");
    }
    const { admission } = this.journal.history(id);
    const limits = admission.plan.objective.extension;
    if (!limits) {
      throw new Error("Parent has no extension ports");
    }
    const attempts = this.db
      .query<{ total: number }, [string]>("SELECT count(*) AS total FROM extension_attempts WHERE id=?")
      .get(id);
    const available = remaining(
      limits,
      this.list(id).map((link) => link.escrow),
      attempts?.total ?? 0,
    );
    if (available.proposals < 1) {
      throw new Error("Attachment proposal budget exhausted");
    }
    const ceiling = this.ancestors(id);
    const { revision, cut } = this.journal.read(id);
    const deadline = Math.min(ceiling, cut.deadline);
    const parent = { cut: { ...cut, deadline }, revision, plan: admission.plan, limits, available };
    let reservation: Reservation;
    try {
      if (prior) {
        throw new Error("Conflicting attachment at this port");
      }
      reservation = admit(parent, command);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      this.db.run("INSERT INTO extension_attempts VALUES(?,?,0)", [id, key]);
      return error;
    }
    return this.register(command, reservation, key);
  }

  private move(command: LinkCommand, actor: string, link: Link): Link {
    const { id, port, child } = link;
    const { from, state, owner, epoch, expected } = authorize(link, command, actor);
    const recorded = this.db
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM extension_history WHERE child=? AND state=?",
      )
      .get(child, state);
    if (recorded && link.state === "running" && state === "running") {
      this.ancestors(id);
      waiting(this.journal.read(id).cut, port);
    }
    if (recorded) {
      return link;
    }
    this.ancestors(id);
    waiting(this.journal.read(id).cut, port);
    checkTime(link.plan, link.deadline);
    const write = this.db.run(
      `UPDATE extension_links SET state=?,owner=?,epoch=?
       WHERE child=? AND state=? AND epoch=? AND owner=?`,
      [state, owner, epoch, child, from, expected, link.owner],
    );
    if (!write.changes) {
      throw new Error("Invalid attachment transition");
    }
    return { ...link, state, owner, epoch };
  }

  apply(command: LinkCommand, actor: string): Link {
    const { id, port, trigger, action } = command;
    if (![id, port, trigger].every(named)) {
      throw new Error("Expected parent, port and trigger identities");
    }
    const result = this.db
      .transaction(() => {
        const link = this.read(id, port);
        if (actor !== "host" && (link?.successor !== actor || link.trigger !== trigger)) {
          throw new Error("No matching attachment grant");
        }
        if (action === "attach" && actor === "host" && command.epoch === undefined) {
          return this.attach(command, link);
        }
        if (!link || command.child !== undefined || command.revision !== undefined) {
          throw new Error("Expected an existing attachment and its epoch");
        }
        return this.move(command, actor, link);
      })
      .immediate();
    // Refusals commit their debit. Storage errors instead roll the transaction back.
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }

  complete(child: string, state: Final): void {
    this.db.run(
      `UPDATE extension_links SET state=? WHERE child=? AND ${open} AND (state='running' OR ?<>'returned')`,
      [state, child, state],
    );
  }

  cancel(id: string): void {
    this.db.run(`UPDATE extension_links SET state='cancelled' WHERE id=? AND ${open}`, [id]);
  }
}

export type { Link } from "./link-state.sqlite.ts";
export { type LinkCommand, Links };
