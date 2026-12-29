import type { Database } from "bun:sqlite";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/** Takes a database from schema `from`, or an empty file, to schema `to`, as the seatd of that schema did. */
export function migrate(
  database: Database,
  { from = 0, to }: { readonly from?: number; readonly to: number },
): void {
  for (const migration of SEATD_MIGRATIONS.slice(from, to)) {
    database.run(migration);
  }
  database.run(`PRAGMA user_version = ${to}`);
}
