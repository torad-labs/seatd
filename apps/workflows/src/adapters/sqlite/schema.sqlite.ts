import { causalSchema } from "./causal.sqlite.ts";
import { SIDE_SCHEMA } from "./reactions-side.sqlite.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reaction_runs(
    run TEXT PRIMARY KEY, principal TEXT NOT NULL, launch_key TEXT NOT NULL,
    admission TEXT NOT NULL, started INTEGER NOT NULL, revision INTEGER NOT NULL,
    phase TEXT NOT NULL, deadline INTEGER NOT NULL, snapshot TEXT NOT NULL,
    UNIQUE(principal,launch_key));
  CREATE INDEX IF NOT EXISTS reaction_ready ON reaction_runs(phase,deadline);
  CREATE TABLE IF NOT EXISTS reaction_projections(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    consumer TEXT NOT NULL, through INTEGER NOT NULL, PRIMARY KEY(run,consumer));
  CREATE TABLE IF NOT EXISTS reaction_entries(
    run TEXT NOT NULL REFERENCES reaction_runs(run), seq INTEGER NOT NULL,
    entry TEXT NOT NULL, PRIMARY KEY(run,seq));
  CREATE INDEX IF NOT EXISTS reaction_receipts ON reaction_entries(run,json_extract(entry, '$.input.receipt.request.operation'));
  ${causalSchema}
  ${SIDE_SCHEMA}`;

export { SCHEMA };
