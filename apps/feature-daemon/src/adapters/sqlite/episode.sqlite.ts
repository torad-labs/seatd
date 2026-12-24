import type { Database, Statement } from "bun:sqlite";
import type { DaemonRunId } from "#features/daemon/daemon-run.repository.ts";
import type {
  EpisodeRepository,
  NewEpisode,
  OpenEpisode,
  StoredEpisode,
  TerminalStamp,
} from "#features/seats/episode.repository.ts";
import type { EpisodeEnd } from "#features/seats/seat.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { classificationOf } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type RecoveryQueries, recoveryQueries } from "./episode-recovery.sqlite.ts";
import {
  END_REASON_ENDS,
  EPISODE_COLUMNS,
  type EpisodeRow,
  toLatestEpisode,
  toOpenEpisode,
  toOptionalEpisode,
  toStoredEpisode,
} from "./episode-row.sqlite.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

/** Mirrors `EPISODE_END_NAMES` in `features/seats/seat.types.ts` (adapters take types only from features). */
const END_REASON_NAMES: Readonly<Record<EpisodeEnd, string>> = {
  natural: "natural",
  signaled: "signaled",
  killed: "killed",
  spawnFailed: "spawn_failed",
  faultTruncated: "fault_truncated",
  daemonShutdown: "daemon_shutdown",
};

type InsertEpisodeParams = [
  number,
  string,
  string | null,
  string,
  number,
  string | null,
  string | null,
  number,
  string,
  number | null,
  string,
  number,
  string,
];

interface EpisodeStatements extends RecoveryQueries {
  readonly insertEpisode: Statement<Record<string, never>, InsertEpisodeParams>;
  readonly stampEpisode: Statement<
    Record<string, never>,
    [number, string, number | null, string | null, string | null, number]
  >;
  readonly selectOpen: Statement<EpisodeRow, []>;
  readonly selectOpenOf: Statement<EpisodeRow, [string]>;
  readonly selectLabel: Statement<{ id: number }, [string]>;
  readonly selectEpisode: Statement<EpisodeRow, [number]>;
  readonly selectAdoption: Statement<EpisodeRow, [number]>;
  readonly selectLabeled: Statement<EpisodeRow, [string]>;
  readonly selectLatest: Statement<EpisodeRow & { readonly bootId: string | null }, [string]>;
  readonly selectProcessStart: Statement<{ startedAt: number | null }, [string, number, string | null]>;
  readonly renameSeat: Statement<Record<string, never>, [string, number]>;
  readonly replaceProcess: Statement<Record<string, never>, [number, string | null, number]>;
}

const INSERT_SQL =
  "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, leader_start, scope, started_at, labels, pipe_origin, seat_kind, is_ephemeral, seat_tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
const STAMP_SQL =
  "UPDATE episodes SET ended_at = ?, end_reason = ?, exit_code = ?, exit_signal = ?, truncation_cause = ? WHERE id = ? AND end_reason IS NULL";
const PROCESS_START_SQL =
  "SELECT MIN(started_at) AS startedAt FROM episodes WHERE seat = ?1 AND id > COALESCE((SELECT MAX(id) FROM episodes WHERE seat = ?1 AND (pid IS NOT ?2 OR scope IS NOT ?3)), 0)";

/** What the repository asks of `episodes`, by name. */
function episodeStatements(database: Database): EpisodeStatements {
  return {
    insertEpisode: database.query<Record<string, never>, InsertEpisodeParams>(INSERT_SQL),
    stampEpisode: database.query(STAMP_SQL),
    selectOpen: database.query(
      `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE end_reason IS NULL ORDER BY id ASC`,
    ),
    // By name, as SQLite would take the index of every episode, and a seat can have many that ended.
    selectOpenOf: database.query(
      `SELECT ${EPISODE_COLUMNS} FROM episodes INDEXED BY episodes_open_seat WHERE end_reason IS NULL AND seat = ? ORDER BY id ASC`,
    ),
    selectLabel: database.query("SELECT id FROM episodes WHERE label = ? AND end_reason IS NULL LIMIT 1"),
    selectEpisode: database.query(`SELECT ${EPISODE_COLUMNS} FROM episodes WHERE id = ?`),
    selectAdoption: database.query(
      `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE pipe_origin = ? ORDER BY id DESC LIMIT 1`,
    ),
    selectLabeled: database.query(
      `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE label = ? ORDER BY id DESC LIMIT 1`,
    ),
    ...recoveryQueries(database),
    selectLatest: database.query(
      `SELECT ${EPISODE_COLUMNS}, (SELECT boot_id FROM daemon_runs WHERE id = episodes.daemon_run_id) AS bootId FROM episodes WHERE seat = ? ORDER BY id DESC LIMIT 1`,
    ),
    selectProcessStart: database.query(PROCESS_START_SQL),
    renameSeat: database.query("UPDATE episodes SET seat = ? WHERE id = ?"),
    replaceProcess: database.query("UPDATE episodes SET pid = ?, leader_start = ? WHERE id = ?"),
  };
}

function openIn(sql: EpisodeStatements, daemonRun: DaemonRunId, episode: NewEpisode): EpisodeId {
  const classification = classificationOf(episode);
  const written = sql.insertEpisode.run(
    daemonRun,
    episode.seat,
    episode.label ?? null,
    episode.provider,
    episode.pid,
    episode.leaderStart ?? null,
    episode.scope ?? null,
    episode.startedAt,
    JSON.stringify(episode.labels),
    episode.pipeOrigin ?? null,
    classification.kind,
    Number(classification.isEphemeral),
    JSON.stringify(classification.tags),
  );
  return mintEpisodeId(written.lastInsertRowid);
}

function stampIn(sql: EpisodeStatements, id: EpisodeId, stamp: TerminalStamp): boolean {
  const written = sql.stampEpisode.run(
    stamp.at,
    END_REASON_NAMES[stamp.reason],
    stamp.exit?.code ?? null,
    stamp.exit?.signal ?? null,
    stamp.cause ?? null,
    id,
  );
  return written.changes === 1;
}

/** Episodes and their terminal stamps in `seatd.db`, table `episodes` (08-repositories-and-storage.md). */
function createEpisodeRepositorySqlite(options: {
  readonly database: Database;
  daemonRun(): DaemonRunId;
}): EpisodeRepository {
  const sql = episodeStatements(options.database);
  return {
    open: (episode: NewEpisode): EpisodeId => openIn(sql, options.daemonRun(), episode),
    stampTerminal: (id: EpisodeId, stamp: TerminalStamp): boolean => stampIn(sql, id, stamp),
    listOpen: (): readonly OpenEpisode[] => sql.selectOpen.all().map(toOpenEpisode),
    listOpenEpisodes: (): readonly StoredEpisode[] => sql.selectOpen.all().map(toStoredEpisode),
    openOf: (seat: SeatName): readonly StoredEpisode[] => sql.selectOpenOf.all(seat).map(toStoredEpisode),
    hasLabel: (label: string): boolean => sql.selectLabel.get(label) !== null,
    get: (id: EpisodeId): StoredEpisode | undefined => toOptionalEpisode(sql.selectEpisode.get(id)),
    latestOf: (seat: SeatName): ReturnType<EpisodeRepository["latestOf"]> =>
      toLatestEpisode(sql.selectLatest.get(seat)),
    latestAdoptionOf: (origin: EpisodeId): StoredEpisode | undefined =>
      toOptionalEpisode(sql.selectAdoption.get(origin)),
    latestLabeled: (label: string): StoredEpisode | undefined =>
      toOptionalEpisode(sql.selectLabeled.get(label)),
    latestEndOf: (seat: SeatName): EpisodeEnd | undefined =>
      END_REASON_ENDS.get(sql.selectLatest.get(seat)?.endReason ?? ""),
    processStartOf: (seat: SeatName, process: Pick<NewEpisode, "pid" | "scope">): number | undefined =>
      sql.selectProcessStart.get(seat, process.pid, process.scope ?? null)?.startedAt ?? undefined,
    listShutDownSince: (at: number): readonly SeatName[] =>
      sql.selectShutDownSince.all(at).map((row) => readSeatName(row.seat)),
    listEndedSince: (at: number): readonly SeatName[] =>
      sql.selectEndedSince.all(at).map((row) => readSeatName(row.seat)),
    listRebootableSince: (at: number): readonly SeatName[] =>
      sql.selectRebootableSince.all(at).map((row) => readSeatName(row.seat)),
    renameSeat: (id: EpisodeId, seat: SeatName): void => {
      sql.renameSeat.run(seat, id);
    },
    replaceProcess: (
      id: EpisodeId,
      { pid, leaderStart }: Parameters<EpisodeRepository["replaceProcess"]>[1],
    ): void => {
      sql.replaceProcess.run(pid, leaderStart ?? null, id);
    },
  };
}

export { createEpisodeRepositorySqlite, episodeStatements };
