import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  annotate,
  annotations,
  changes,
  observation,
  ordinal,
  visibleCorrection,
} from "./tap-annotations.sqlite.ts";
import { bindingGrants, GRANT_PREFIX } from "./tap-bindings.sqlite.ts";
import { projection } from "./tap-causality.sqlite.ts";
import { identifier, numberIn, profile, type TapProfile } from "./tap-fields.sqlite.ts";
import { bindTapSink, listTapSinkRuns, resolveTapSink, TAP_SINKS_SCHEMA } from "./tap-sinks.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const MAX_PAGE = 64;
const schema = `
  CREATE TABLE IF NOT EXISTS tap_grants(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    subscriber TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run,subscriber,revision));
  ${TAP_SINKS_SCHEMA}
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

  bindSink(root: string, destination: string): void {
    bindTapSink(this.db, { root, destination });
  }

  resolveSink(id: string): string | undefined {
    return resolveTapSink(this.db, id);
  }

  sinkRuns(): { readonly run: string; readonly destination: string }[] {
    return listTapSinkRuns(this.db);
  }

  /** Optional delivery happens after admission. A full or unavailable tap
   * store must not turn a committed launch into a failure. */
  activate(id: string): void {
    try {
      const row = this.db
        .query<{ admission: string }, [string]>(
          "SELECT admission FROM reaction_runs WHERE run=? AND principal='host'",
        )
        .get(id);
      if (!row) {
        return;
      }
      for (const grant of bindingGrants(JSON.parse(row.admission))) {
        const address: Address = [id, grant.id, grant.revision];
        if (!this.lookup(address)) {
          this.install(id, grant);
        }
      }
    } catch (error) {
      let reason = "unavailable";
      if (error instanceof Error) {
        reason = error.message;
      }
      void Bun.stderr
        .write(`Observation delivery gap for ${JSON.stringify(id)}: ${reason}\n`)
        .catch(reportError);
    }
  }

  submit(payload: JsonObject, actor: string): unknown {
    const { action } = payload;
    const id = runId(payload.id);
    if (action !== "ack" && action !== "deltas") {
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
          const grant = profile(payload.profile);
          if (grant.id.startsWith(GRANT_PREFIX)) {
            throw new Error("Reserved binding subscriber");
          }
          this.install(id, grant);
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
    const linked = grant.fields.includes("operation.decision");
    const head = revision + ordinal(this.db, run, Number.MAX_SAFE_INTEGER, linked);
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
    const linked = grant.fields.includes("operation.decision");
    const notes = changes(this.db, run, range, linked);
    const first = start - ordinal(this.db, run, start, linked);
    const count = through - start - notes.length;
    const entries = this.db
      .query<{ seq: number; entry: string }, [string, number, number]>(
        "SELECT seq,entry FROM reaction_entries WHERE run=? AND seq>? AND seq<=? ORDER BY seq",
      )
      .all(run, first, first + count);
    const projectEntry = projection(this.db, run, grant);
    const deltas: unknown[] = [];
    let index = 0;
    let entryIndex = 0;
    for (let cursor = start + 1; cursor <= through; cursor += 1) {
      const note = notes[index];
      if (note?.cursor === cursor) {
        if (!linked || visibleCorrection(grant, note)) {
          deltas.push({ source: "annotation", ...observation(grant, note) });
        }
        index += 1;
      } else {
        const row = entries[entryIndex];
        entryIndex += 1;
        if (!row) {
          throw new Error("Missing observation source");
        }
        const projected = projectEntry(JSON.parse(row.entry));
        deltas.push({ source: "reaction", cursor, seq: row.seq, sign: 1, ...projected });
      }
    }
    return deltas;
  }
}

export { Taps };
