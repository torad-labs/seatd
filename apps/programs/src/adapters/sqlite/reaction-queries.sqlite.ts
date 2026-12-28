import type { Database } from "bun:sqlite";
import type { Entry, Receipt } from "../../run/reactions.types.ts";
import { receiptBytes } from "./reactions-side.sqlite.ts";

export class ReactionQueries {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  accepted(run: string, incoming: Receipt): boolean {
    const prior = this.db
      .query<{ proof: string }, [string, string]>(
        `SELECT json_extract(entry, '$.input.receipt') AS proof FROM reaction_entries
      WHERE run=? AND json_extract(entry, '$.input.receipt.request.operation')=?`,
      )
      .get(run, incoming.request.operation);
    if (!prior) {
      return false;
    }
    if (receiptBytes(JSON.parse(prior.proof)) !== receiptBytes(incoming)) {
      throw new Error("Conflicting receipt for settled operation");
    }
    return true;
  }

  fence(): void {
    // The version fence commits atomically with the first compact row.
    if (this.db.query("SELECT 1 FROM pragma_user_version WHERE user_version=1").get()) {
      this.db.run("PRAGMA user_version = 2");
    }
  }
  dispatch(run: string, operation: string): Entry | undefined {
    const row = this.db
      .query<{ entry: string }, [string, string]>(
        `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='dispatch'
       AND json_extract(entry,'$.cut.request.operation')=? ORDER BY seq LIMIT 1`,
      )
      .get(run, operation);
    if (row) {
      return JSON.parse(row.entry);
    }
  }

  hasRequest(run: string): boolean {
    return (
      this.db
        .query(
          "SELECT 1 FROM reaction_entries WHERE run=? AND json_extract(entry,'$.cut.request') IS NOT NULL LIMIT 1",
        )
        .get(run) !== null
    );
  }

  hasUnsettledDispatch(run: string): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM reaction_entries d INDEXED BY reaction_dispatches
           WHERE d.run=? AND json_extract(d.entry,'$.input.kind')='dispatch'
           AND NOT EXISTS (SELECT 1 FROM reaction_entries r WHERE r.run=d.run
             AND json_extract(r.entry,'$.input.receipt.request.operation')=json_extract(d.entry,'$.cut.request.operation'))
           LIMIT 1`,
        )
        .get(run) !== null
    );
  }
}
