import type { JsonObject } from "@seatd/protocol/json-value.types";
import { Allocations } from "./allocations.sqlite.ts";
import { annotate, annotations, changes, observation, ordinal } from "./tap-annotations.sqlite.ts";
import { identifier, numberIn, profile, project, type TapProfile } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const MAX_PAGE = 64;
const schema = `
  CREATE TABLE IF NOT EXISTS signal_contracts(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    channel TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(run,channel));
  CREATE TABLE IF NOT EXISTS tap_grants(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    subscriber TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run,subscriber,revision));
  ${annotations}`;

type Address = [string, string, number];
interface Grant {
  profile: string;
  delivered: number;
  acknowledged: number;
  revoked: number;
}

function host(actor: string): void {
  if (actor !== "host") {
    throw new Error("Host authority required for observations");
  }
}

function runId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0 || id.includes("\0")) {
    throw new Error("Expected observation run");
  }
  return id;
}

class Taps {
  private readonly db: WorkflowStore["db"];

  constructor({ db }: WorkflowStore) {
    this.db = db;
    db.transaction(() => db.run(schema)).immediate();
  }

  submit(payload: JsonObject, actor: string): unknown {
    const { action } = payload;
    const id = runId(payload.id);
    if (action !== "ack" && action !== "deltas" && action !== "allocations") {
      host(actor);
    }
    return this.db
      .transaction(() => {
        const current = this.db
          .query<{ revision: number }, [string]>("SELECT revision FROM reaction_runs WHERE run=?")
          .get(id);
        if (!current) {
          throw new Error("Observation unavailable");
        }
        if (action === "subscribe") {
          this.install(id, profile(payload.profile));
          return { subscribed: true };
        }
        if (action === "annotate") {
          annotate(this.db, id, current.revision, payload.record);
          return { recorded: true };
        }
        return this.access([id, identifier(payload.subscriber), numberIn(payload.revision, 1)], payload, {
          actor,
          revision: current.revision,
        });
      })
      .immediate();
  }

  private lookup(address: Address): Grant | null {
    return this.db
      .query<Grant, Address>("SELECT * FROM tap_grants WHERE run=? AND subscriber=? AND revision=?")
      .get(...address);
  }

  // Reading order cannot decide which rule owns the meaning of a channel.
  private pin(run: string, grant: TapProfile): void {
    for (const rule of grant.signals ?? []) {
      const { required: _obligation, values, ...contract } = rule;
      const mapping = values.map((value) => JSON.stringify(value)).toSorted();
      const definition = JSON.stringify({ ...contract, mapping });
      this.db.run("INSERT OR IGNORE INTO signal_contracts VALUES (?,?,?)", [run, rule.id, definition]);
      if (
        !this.db
          .query("SELECT 1 FROM signal_contracts WHERE run=? AND channel=? AND definition=?")
          .get(run, rule.id, definition)
      ) {
        throw new Error("Conflicting signal channel; use a new channel identity");
      }
    }
  }

  private install(run: string, grant: TapProfile): void {
    const address: Address = [run, grant.id, grant.revision];
    const wire = JSON.stringify(grant);
    const existing = this.lookup(address);
    if (existing) {
      if (existing.revoked !== 0 || existing.profile !== wire) {
        throw new Error("Observation revision already pinned");
      }
      return;
    }
    if (this.db.query("SELECT 1 FROM tap_grants WHERE run=? LIMIT 1 OFFSET 63").get(run)) {
      throw new Error("Observation profile limit reached");
    }
    this.pin(run, grant);
    this.db.run("INSERT INTO tap_grants(run,subscriber,revision,profile) VALUES (?,?,?,?)", [
      ...address,
      wire,
    ]);
  }

  private access(
    address: Address,
    payload: JsonObject,
    { actor, revision }: { actor: string; revision: number },
  ): unknown {
    const row = this.lookup(address);
    if (!row) {
      throw new Error("Observation unavailable");
    }
    const where = "WHERE run=? AND subscriber=? AND revision=?";
    if (payload.action === "revoke") {
      this.db.run(`UPDATE tap_grants SET revoked=1 ${where}`, address);
      return { revoked: true };
    }
    const grant: TapProfile = JSON.parse(row.profile);
    if (row.revoked !== 0 || (actor !== "host" && actor !== grant.reader)) {
      throw new Error("Observation unavailable");
    }
    if (payload.action === "allocations") {
      if (!grant.signals) {
        throw new Error("No approved signal profile");
      }
      return new Allocations(this.db).page(address[0], grant, {
        after: numberIn(payload.after, 0),
        limit: numberIn(payload.limit, 1, MAX_PAGE),
      });
    }
    if (payload.action === "ack") {
      const through = numberIn(payload.through, row.acknowledged, row.delivered);
      this.db.run(`UPDATE tap_grants SET acknowledged=? ${where}`, [through, ...address]);
      return { acknowledged: through };
    }
    if (payload.action !== "deltas") {
      throw new Error("Unknown observation request");
    }
    const after = numberIn(payload.after, 0, row.delivered);
    const limit = numberIn(payload.limit, 1, MAX_PAGE);
    const [run] = address;
    const head = revision + ordinal(this.db, run);
    const start = Math.max(after, head - grant.retention);
    const through = Math.min(head, start + limit);
    const deltas = this.page(run, grant, { start, through });
    if (through > row.delivered) {
      this.db.run(`UPDATE tap_grants SET delivered=? ${where}`, [through, ...address]);
    }
    return {
      acknowledged: row.acknowledged,
      head,
      through,
      ...(start > after && { gap: { from: after + 1, through: start } }),
      deltas,
    };
  }

  private page(run: string, grant: TapProfile, range: { start: number; through: number }): unknown[] {
    const { start, through } = range;
    const notes = changes(this.db, run, start, through);
    const first = start - ordinal(this.db, run, start);
    const count = through - start - notes.length;
    const entries = this.db
      .query<{ seq: number; entry: string }, [string, number, number]>(
        "SELECT seq,entry FROM reaction_entries WHERE run=? AND seq>? AND seq<=? ORDER BY seq",
      )
      .all(run, first, first + count);
    const deltas: unknown[] = [];
    let index = 0;
    for (let cursor = start + 1; cursor <= through; cursor += 1) {
      const note = notes[index];
      if (note?.cursor === cursor) {
        deltas.push({ source: "annotation", ...observation(grant, note) });
        index += 1;
      } else {
        const row = entries[deltas.length - index];
        if (!row) {
          throw new Error("Missing observation source");
        }
        const fields = project(grant, JSON.parse(row.entry));
        deltas.push({ source: "reaction", cursor, seq: row.seq, sign: 1, fields });
      }
    }
    return deltas;
  }
}

export { Taps };
