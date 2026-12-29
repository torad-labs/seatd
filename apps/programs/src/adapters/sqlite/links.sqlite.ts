import type { Extension } from "@seatd/program/reactions";
import { text } from "@seatd/program/schema";
import type { ChildResult } from "../../run/child-result.types.ts";
import type { Admission, Request } from "../../run/reactions.policy.ts";
import type { Broker } from "./broker.sqlite.ts";
import { fingerprint, type LinkCommand } from "./link-command.sqlite.ts";
import { admit, checkTime, type Reservation, remaining, waiting } from "./link-escrow.sqlite.ts";
import { hashedReservation, populateDynamicProposal } from "./link-proposal.sqlite.ts";
import { authorize, decode, type Final, type Link, open, type Row, schema } from "./link-state.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import {
  ancestorCeilingOf,
  readSubprogramEscrowUsage,
  SUBPROGRAM_SCHEMA,
} from "./subprogram-schema.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

class Links {
  private readonly db: WorkflowStore["db"];
  private readonly journal: ReactionStore;

  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.journal = new ReactionStore(store);
    this.db
      .transaction(() => {
        this.db.run(schema);
        this.db.run(SUBPROGRAM_SCHEMA);
      })
      .immediate();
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

  attemptCount(id: string): number {
    const row = this.db
      .query<{ total: number }, [string]>("SELECT count(*) AS total FROM extension_attempts WHERE id=?")
      .get(id);
    return row?.total ?? 0;
  }

  private ancestors(run: string): number {
    return ancestorCeilingOf(this.db, this.journal, { run });
  }

  private register(
    command: LinkCommand,
    reservation: Reservation,
    fingerprintKey: string,
    slot?: string,
  ): Link {
    const { id, port, trigger } = command;
    const child = `child:${crypto.randomUUID()}`;
    const digest = Bun.SHA256.hash(JSON.stringify(hashedReservation(reservation)), "hex");
    const pin = {
      id,
      port,
      trigger,
      child,
      digest,
      ...reservation,
      ...(slot !== undefined && { continuation: true as const }),
    };
    this.db.run("INSERT INTO extension_attempts VALUES(?,?,1)", [id, fingerprintKey]);
    this.db.run("INSERT INTO extension_links VALUES(?,?,?,?,'host',1,'attached')", [
      id,
      slot ?? port,
      child,
      JSON.stringify(pin),
    ]);
    return { ...pin, owner: "host", epoch: 1, state: "attached" };
  }

  private accepted(id: string, key: string, prior: Link | undefined): Link | undefined {
    const sql = "SELECT accepted FROM extension_attempts WHERE id=? AND fingerprint=?";
    const existing = this.db.query<{ accepted: number }, [string, string]>(sql).get(id, key);
    if (existing?.accepted && prior) {
      return prior;
    }
    if (existing) {
      throw new Error("Attachment proposal previously refused");
    }
  }

  private availableFor(id: string): {
    admission: Admission;
    limits: Extension;
    available: ReturnType<typeof remaining>;
  } {
    const admission = this.journal.admission(id);
    const limits = admission.plan.objective.extension;
    if (!limits) {
      throw new Error("Parent has no extension ports");
    }
    const sub = readSubprogramEscrowUsage(this.db, id);
    const escrows = [...this.list(id).map((link) => link.escrow), ...sub.escrows];
    return { admission, limits, available: remaining(limits, escrows, this.attemptCount(id) + sub.attempts) };
  }

  private attach(
    command: LinkCommand,
    prior: Link | undefined,
    dynamic?: { slot: string; request: Request; broker: Broker },
  ): Link | Error {
    const { id } = command;
    const key = dynamic?.slot ?? fingerprint(command);
    const accepted = this.accepted(id, key, prior);
    if (accepted) {
      return accepted;
    }
    const { admission, limits, available } = this.availableFor(id);
    if (available.proposals < 1) {
      const exhausted = new Error("Attachment proposal budget exhausted");
      if (dynamic) {
        return exhausted;
      }
      throw exhausted;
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
      if (cut.request?.attachment && cut.phase === "sent" && !dynamic) {
        throw new Error("The running program owns this proposal");
      }
      if (dynamic) {
        populateDynamicProposal(command, dynamic, parent.plan);
      }
      reservation = admit(parent, command);
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      this.db.run("INSERT INTO extension_attempts VALUES(?,?,0)", [id, key]);
      return error;
    }
    return this.register(command, reservation, key, dynamic?.slot);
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
      waiting(this.journal.read(id).cut, port, link.trigger);
    }
    if (recorded) {
      return link;
    }
    this.ancestors(id);
    waiting(this.journal.read(id).cut, port, link.trigger);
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

  /** The private slot is fenced from external transitions. A restart
   * reuses the registered child even if only the trigger committed before exit. */
  continueRun(request: Request, broker: Broker): Link | Error {
    const { run: id, action: port, operation: trigger } = request;
    const slot = `continuation:${Bun.SHA256.hash(JSON.stringify([port, trigger]), "hex")}`;
    return this.db
      .transaction(() => {
        const { revision, cut } = this.journal.read(id);
        if (cut.phase !== "sent" || JSON.stringify(cut.request) !== JSON.stringify(request)) {
          throw new Error("Stale attachment operation");
        }
        const prior = this.read(id, slot);
        if (prior) {
          if (
            !prior.continuation ||
            prior.trigger !== trigger ||
            prior.port !== port ||
            prior.state !== "running"
          ) {
            throw new Error("Attachment is no longer active");
          }
          this.ancestors(id);
          return prior;
        }
        const command = { id, port, trigger, revision, action: "attach" };
        const link = this.attach(command, prior, { slot, request, broker });
        if (link instanceof Error) {
          return link;
        }
        return this.move({ id, port, trigger, action: "trigger", epoch: 1 }, "host", link);
      })
      .immediate();
  }

  apply(command: LinkCommand, actor: string): Link {
    const { id, port, trigger, action } = command;
    if (![id, port, trigger].every(text)) {
      throw new Error("Expected parent, port and trigger identities");
    }
    const result = this.db
      .transaction(() => {
        const link = this.read(id, port);
        if (link?.continuation) {
          throw new Error("A continuation belongs to its issuing operation");
        }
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

  settle(link: Link, result: ChildResult): void {
    let state: Final = "failed";
    if (result.status === "success") {
      state = "returned";
    } else if (result.status === "cancelled") {
      state = "cancelled";
    }
    const changed = this.db.run(
      `UPDATE extension_links SET pin=json_set(pin,'$.result',json(?)),state=?
       WHERE child=? AND state=? AND epoch=? AND ${open}`,
      [JSON.stringify(result), state, link.child, link.state, link.epoch],
    );
    if (!changed.changes) {
      throw new Error("Stale child settlement");
    }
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

export type { LinkCommand } from "./link-command.sqlite.ts";
export type { Link } from "./link-state.sqlite.ts";
export { Links };
