import type { Database } from "bun:sqlite";
import { causalSchema } from "./causal.sqlite.ts";
import { SIDE_SCHEMA } from "./reactions-side.sqlite.ts";
import { SERVICE_EPOCHS_SCHEMA } from "./service-epochs.sqlite.ts";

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
  CREATE INDEX IF NOT EXISTS reaction_turns ON reaction_entries(run,json_extract(entry,'$.input.scope'),
    json_extract(entry,'$.input.key'),json_extract(entry,'$.input.event')) WHERE json_extract(entry,'$.input.kind')='keyed';
  CREATE INDEX IF NOT EXISTS reaction_callbacks ON reaction_entries(run,json_extract(entry,'$.input.token'))
    WHERE json_extract(entry,'$.input.kind')='awake';
  CREATE INDEX IF NOT EXISTS reaction_dispatches ON reaction_entries(run,json_extract(entry,'$.cut.request.operation'),seq)
    WHERE json_extract(entry,'$.input.kind')='dispatch';
  CREATE INDEX IF NOT EXISTS reaction_receipts ON reaction_entries(run,json_extract(entry, '$.input.receipt.request.operation'));
  CREATE TABLE IF NOT EXISTS proof_revisions(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, position TEXT NOT NULL, port TEXT, source TEXT, entry TEXT NOT NULL,
    PRIMARY KEY(run,ordinal), UNIQUE(run,position));
  CREATE INDEX IF NOT EXISTS proof_port ON proof_revisions(run,port,ordinal);
  CREATE INDEX IF NOT EXISTS proof_source ON proof_revisions(run,source,ordinal);
  ${causalSchema}
  CREATE INDEX IF NOT EXISTS reaction_origin_steps ON reaction_origins(run,seq);
  ${SIDE_SCHEMA}
  ${SERVICE_EPOCHS_SCHEMA}`;

export function initializeJournal(db: Database): void {
  db.transaction(() => {
    db.run(SCHEMA);
    // Only claims that already existed on upgrade may lack the protocol pin.
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reaction_turn_prefix'").get()) {
      db.run(`CREATE TABLE reaction_turn_prefix(run TEXT PRIMARY KEY REFERENCES reaction_runs(run) ON DELETE CASCADE, through INTEGER NOT NULL);
        INSERT INTO reaction_turn_prefix SELECT run,revision FROM reaction_runs WHERE revision>0;`);
    }
    if (
      !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reaction_cluster_prefix'").get()
    ) {
      db.run(`CREATE TABLE reaction_cluster_prefix(run TEXT PRIMARY KEY, through INTEGER NOT NULL);
        INSERT INTO reaction_cluster_prefix SELECT run,revision FROM reaction_runs
        WHERE json_array_length(admission,'$.plan.clusters') > 0;`);
    }
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reaction_legacy_prefix'").get()) {
      db.run(`CREATE TABLE reaction_legacy_prefix(run TEXT PRIMARY KEY, through INTEGER NOT NULL);
          INSERT INTO reaction_legacy_prefix SELECT run,revision FROM reaction_runs WHERE revision>0;`);
    }
  }).immediate();
}
