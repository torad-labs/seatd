import { Database } from "bun:sqlite";
import { isAttemptEndReason, isAttemptId } from "@seatd/protocol/attempt-evidence";
import { isSeatEpisodeId } from "@seatd/protocol/verb-kill-episode";
import type { Environment } from "../../extensions/attempt-leases/attempt-lease.types.ts";
import type { AttemptLeaseStore } from "../../extensions/attempt-leases/attempt-lease-store.port.ts";

const SCHEMA = `
CREATE TABLE environments (
  environment_id TEXT PRIMARY KEY,
  fence INTEGER NOT NULL CHECK (fence BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('leased','quarantined','available')),
  run_id TEXT, episode_id TEXT UNIQUE, lease_id TEXT UNIQUE, seat_episode TEXT,
  expires_at_ms INTEGER, end_reason TEXT
) STRICT;`;

const LIST = `SELECT environment_id AS environmentId, fence, state,
  run_id AS runId, episode_id AS episodeId, lease_id AS leaseId,
  seat_episode AS generation, expires_at_ms AS expiresAtMs, end_reason AS endReason FROM environments`;

interface Row {
  readonly environmentId: string;
  readonly fence: number;
  readonly state: string;
  readonly runId: string | null;
  readonly episodeId: string | null;
  readonly leaseId: string | null;
  readonly generation: string | null;
  readonly expiresAtMs: number | null;
  readonly endReason: string | null;
}

function decode(row: Row): Environment {
  const { environmentId, fence, state, runId, episodeId, leaseId, generation, expiresAtMs, endReason } = row;
  if (!(isAttemptId(environmentId) && Number.isSafeInteger(fence) && fence > 0)) {
    throw new Error("invalid attempt fence");
  }
  if (
    state === "available" &&
    [runId, episodeId, leaseId, generation, expiresAtMs, endReason].every((field) => field === null)
  ) {
    return { environmentId, fence, state };
  }
  if (
    isAttemptId(runId) &&
    isAttemptId(episodeId) &&
    isAttemptId(leaseId) &&
    isSeatEpisodeId(generation) &&
    expiresAtMs !== null &&
    Number.isSafeInteger(expiresAtMs) &&
    expiresAtMs >= 0
  ) {
    const binding = { environmentId, fence, runId, episodeId, leaseId, generation, expiresAtMs };
    if (state === "leased" && endReason === null) {
      return { ...binding, state, endReason };
    }
    if (state === "quarantined" && isAttemptEndReason(endReason)) {
      return { ...binding, state, endReason };
    }
  }
  throw new Error("invalid attempt state");
}

function save(db: Database, row: Environment): void {
  let bound: Exclude<Environment, { state: "available" }> | undefined;
  if (row.state !== "available") {
    bound = row;
  }
  db.run(
    `INSERT INTO environments VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(environment_id) DO UPDATE SET fence=excluded.fence, state=excluded.state,
     run_id=excluded.run_id, episode_id=excluded.episode_id, lease_id=excluded.lease_id,
     seat_episode=excluded.seat_episode, expires_at_ms=excluded.expires_at_ms, end_reason=excluded.end_reason`,
    [
      row.environmentId,
      row.fence,
      row.state,
      bound?.runId ?? null,
      bound?.episodeId ?? null,
      bound?.leaseId ?? null,
      bound?.generation ?? null,
      bound?.expiresAtMs ?? null,
      bound?.endReason ?? null,
    ],
  );
}

function apply(
  db: Database,
  initial: ReadonlyMap<string, Environment>,
  rows: ReadonlyMap<string, Environment>,
): void {
  for (const key of initial.keys()) {
    if (!rows.has(key)) {
      throw new Error("missing environment");
    }
  }
  for (const [key, row] of rows) {
    const prior = initial.get(key);
    if (key !== row.environmentId || row.fence < (prior?.fence ?? 1)) {
      throw new Error("invalid environment fence");
    }
    if (row !== prior) {
      save(db, row);
    }
  }
}

interface AuthorityFile {
  readonly isNew: boolean;
  verify(): void;
}

/** One writer under the daemon lease. An unexpected external write invalidates this instance. */
export function openAttemptStore(path: string, file: AuthorityFile): AttemptLeaseStore {
  const db = new Database(path, { readwrite: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA secure_delete = ON");
    if (file.isNew) {
      db.transaction(() => db.run(SCHEMA)).immediate();
    }
    const version = db.query<{ revision: number }, []>(
      "SELECT data_version AS revision FROM pragma_data_version",
    );
    const revision = version.get()?.revision;
    const list = db.query<Row, []>(LIST);
    return {
      transaction<T>(run: (rows: Map<string, Environment>) => T): T {
        file.verify();
        return db
          .transaction((): T => {
            if (version.get()?.revision !== revision) {
              throw new Error("attempt lease store changed");
            }
            const prior = new Map<string, Environment>();
            for (const row of list.all()) {
              prior.set(row.environmentId, decode(row));
            }
            const rows = new Map(prior);
            const result = run(rows);
            apply(db, prior, rows);
            file.verify();
            return result;
          })
          .immediate();
      },
      [Symbol.dispose](): void {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
