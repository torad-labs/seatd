import { replayStart } from "../../run/initial.policy.ts";
import type { Admission, Cut, Entry } from "../../run/reactions.types.ts";
import {
  type EpochHistory,
  type ServiceEpochSummary,
  serviceEpochAllowance,
} from "../../run/service-epoch.policy.ts";
import { turnPrefix } from "./reactions-side.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];

const SERVICE_EPOCHS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS reaction_service_epochs(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    epoch INTEGER NOT NULL,
    from_seq INTEGER NOT NULL,
    through_seq INTEGER NOT NULL,
    closed_requests INTEGER NOT NULL,
    archived_at INTEGER NOT NULL,
    PRIMARY KEY(run, epoch));`;

function prefixesForRun(
  db: Database,
  run: string,
): {
  readonly legacyThrough?: number;
  readonly clusterThrough?: number;
  readonly turnThrough?: number;
} {
  return {
    ...db
      .query<{ legacyThrough: number }, [string]>(
        "SELECT through AS legacyThrough FROM reaction_legacy_prefix WHERE run=?",
      )
      .get(run),
    ...db
      .query<{ clusterThrough: number }, [string]>(
        "SELECT through AS clusterThrough FROM reaction_cluster_prefix WHERE run=?",
      )
      .get(run),
    ...turnPrefix(db, run),
  };
}

// Only earlier occurrences of keys used in this epoch matter. The reaction_turns
// index answers each lookup without copying the entire key history on rollover.
function priorKeys(db: Database, run: string, entries: readonly Entry[]): string[] {
  const seen = new Set<string>();
  const lookup = db.query(
    `SELECT 1 FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
       AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=? AND seq<? LIMIT 1`,
  );
  for (const { input } of entries) {
    if (input.kind === "keyed" && lookup.get(run, input.scope, input.key, entries[0]?.seq ?? 1)) {
      seen.add(JSON.stringify([input.scope, input.key]));
    }
  }
  return [...seen];
}

function firstSequence(db: Database, run: string, epoch: number): number {
  if (epoch === 1) {
    return 1;
  }
  const prior = db
    .query<{ end: number }, [string, number]>(
      "SELECT through_seq AS end FROM reaction_service_epochs WHERE run=? AND epoch=?",
    )
    .get(run, epoch - 1);
  if (!prior) {
    throw new Error(`Unknown service epoch ${epoch} for ${run}`);
  }
  return prior.end + 1;
}

function recordServiceEpochRollover(
  db: Database,
  run: string,
  options: {
    readonly admission: Admission;
    readonly before: Cut;
    readonly after: Cut;
    readonly throughSeq: number;
    readonly at: number;
  },
): void {
  if (options.before.serviceEpoch === options.after.serviceEpoch) {
    return;
  }
  const epoch = options.before.serviceEpoch ?? 1;
  db.run("INSERT INTO reaction_service_epochs VALUES (?,?,?,?,?,?)", [
    run,
    epoch,
    firstSequence(db, run, epoch),
    options.throughSeq,
    serviceEpochAllowance(options.admission).epochCeiling,
    options.at,
  ]);
}

function listServiceEpochs(db: Database, run: string): ServiceEpochSummary[] {
  return db
    .query<ServiceEpochSummary, [string]>(
      `SELECT epoch, from_seq AS fromSeq, through_seq AS throughSeq,
         closed_requests AS closedRequests, archived_at AS archivedAt
       FROM reaction_service_epochs WHERE run=? ORDER BY epoch`,
    )
    .all(run);
}

function loadEpochEntries(
  db: Database,
  run: string,
  range: { readonly fromSeq: number; readonly throughSeq: number },
): {
  readonly entries: readonly Entry[];
  readonly priorDispatches: Readonly<Record<number, Entry>> | undefined;
} {
  if (range.throughSeq < range.fromSeq) {
    return { entries: [], priorDispatches: undefined };
  }
  const rows = db
    .query<{ entry: string }, [string, number, number]>(
      "SELECT entry FROM reaction_entries WHERE run=? AND seq>=? AND seq<=? ORDER BY seq",
    )
    .all(run, range.fromSeq, range.throughSeq);
  if (rows.length !== range.throughSeq - range.fromSeq + 1) {
    throw new Error(`Missing reaction entries for ${run} epoch range ${range.fromSeq}..${range.throughSeq}`);
  }
  const entries = rows.map((row): Entry => JSON.parse(row.entry));
  const collectedPrior: Record<number, Entry> = {};
  let hasPriorDispatch = false;
  for (const entry of entries) {
    if (entry.input.kind === "lateReceipt" && entry.input.dispatch < range.fromSeq) {
      const dispatchRow = db
        .query<{ entry: string }, [string, number]>(
          "SELECT entry FROM reaction_entries WHERE run=? AND seq=?",
        )
        .get(run, entry.input.dispatch);
      if (dispatchRow !== null) {
        collectedPrior[entry.input.dispatch] = JSON.parse(dispatchRow.entry);
        hasPriorDispatch = true;
      }
    }
  }
  let priorDispatches: Readonly<Record<number, Entry>> | undefined;
  if (hasPriorDispatch) {
    priorDispatches = collectedPrior;
  }
  return { entries, priorDispatches };
}

function activeClosedRequests(db: Database, run: string, fromSeq: number): number {
  const row = db
    .query<{ total: number }, [string, number]>(
      `SELECT count(*) AS total FROM reaction_entries
       WHERE run=? AND seq>=? AND (
         json_extract(entry,'$.input.kind') IN ('receipt','unknown')
         OR (json_extract(entry,'$.input.kind')='expire' AND json_extract(entry,'$.cut.event')='check.expired')
         OR (json_extract(entry,'$.cut.phase')='answered'
           AND json_extract(entry,'$.cut.cause')=seq
           AND json_extract(entry,'$.cut.forbidden') IS NOT NULL)
       )`,
    )
    .get(run, fromSeq);
  return row?.total ?? 0;
}

function readServiceEpochHistory(
  db: Database,
  run: string,
  options: {
    readonly epoch: number;
    readonly row: { readonly admission: string; readonly started: number; readonly revision: number };
  },
): EpochHistory {
  const { epoch, row } = options;
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid service epoch ${epoch}`);
  }
  const admission: Admission = JSON.parse(row.admission);
  const prefixes = prefixesForRun(db, run);
  const fromSeq = firstSequence(db, run, epoch);
  const archived = db
    .query<{ end: number; count: number }, [string, number]>(
      "SELECT through_seq AS end, closed_requests AS count FROM reaction_service_epochs WHERE run=? AND epoch=?",
    )
    .get(run, epoch);
  const throughSeq = archived?.end ?? row.revision;
  const loaded = loadEpochEntries(db, run, { fromSeq, throughSeq });
  let baseCut: Cut;
  if (fromSeq === 1) {
    baseCut = replayStart({ admission, started: row.started, entries: loaded.entries, ...prefixes });
  } else {
    const prior = db
      .query<{ entry: string }, [string, number]>("SELECT entry FROM reaction_entries WHERE run=? AND seq=?")
      .get(run, fromSeq - 1);
    if (!prior) {
      throw new Error(`Missing service checkpoint at ${fromSeq - 1}`);
    }
    const checkpoint: Entry = JSON.parse(prior.entry);
    baseCut = checkpoint.cut;
  }
  return {
    ...prefixes,
    epoch,
    fromSeq,
    throughSeq,
    closedRequests: archived?.count ?? activeClosedRequests(db, run, fromSeq),
    baseCut,
    seenKeys: priorKeys(db, run, loaded.entries),
    ...(loaded.priorDispatches !== undefined && { priorDispatches: loaded.priorDispatches }),
    admission,
    started: row.started,
    entries: loaded.entries,
  };
}

export { listServiceEpochs, readServiceEpochHistory, recordServiceEpochRollover, SERVICE_EPOCHS_SCHEMA };
