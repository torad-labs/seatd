import type { Database, Statement } from "bun:sqlite";
import type { DaemonRunId } from "#features/daemon/daemon-run.repository.ts";
import type {
  EpisodeRepository,
  NewEpisode,
  OpenEpisode,
  StoredEpisode,
  TerminalStamp,
} from "#features/seats/episode.repository.ts";
import type { EpisodeEnd, SeatExit } from "#features/seats/seat.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { mintEpisodeId, readScopeName, readSeatName } from "./row-values.policy.ts";

/**
 * The `end_reason` spelling of each ending. This mirrors `EPISODE_END_NAMES` in
 * `features/seats/seat.types.ts`, duplicated because an adapter takes only types from features.
 */
const END_REASON_NAMES: Readonly<Record<EpisodeEnd, string>> = {
  natural: "natural",
  signaled: "signaled",
  killed: "killed",
  spawnFailed: "spawn_failed",
  faultTruncated: "fault_truncated",
  daemonShutdown: "daemon_shutdown",
};

/**
 * The reverse lookup, for reading a stamped row back into an `EpisodeEnd`. A Map because the
 * `end_reason` spellings are snake_case and object keys must be camelCase.
 */
const END_REASON_ENDS: ReadonlyMap<string, EpisodeEnd> = new Map([
  ["natural", "natural"],
  ["signaled", "signaled"],
  ["killed", "killed"],
  ["spawn_failed", "spawnFailed"],
  ["fault_truncated", "faultTruncated"],
  ["daemon_shutdown", "daemonShutdown"],
]);

interface EpisodeRow {
  readonly id: number;
  readonly seat: string;
  readonly label: string | null;
  readonly provider: string;
  readonly pid: number | null;
  readonly scope: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly endReason: string | null;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly truncationCause: string | null;
  readonly labels: string;
}

interface EpisodeStatements {
  readonly insertEpisode: Statement<
    Record<string, never>,
    [number, string, string | null, string, number, string | null, number, string]
  >;
  readonly stampEpisode: Statement<
    Record<string, never>,
    [number, string, number | null, string | null, string | null, number]
  >;
  readonly selectOpen: Statement<EpisodeRow, []>;
  readonly selectLabel: Statement<{ id: number }, [string]>;
  readonly selectEpisode: Statement<EpisodeRow, [number]>;
  readonly selectShutDownSince: Statement<{ seat: string }, [number]>;
  readonly selectEndedSince: Statement<{ seat: string }, [number]>;
  readonly selectRebootableSince: Statement<{ seat: string }, [number]>;
  readonly selectLatest: Statement<EpisodeRow & { readonly bootId: string | null }, [string]>;
  readonly selectProcessStart: Statement<{ startedAt: number | null }, [string, number, string | null]>;
  readonly renameSeat: Statement<Record<string, never>, [string, number]>;
  readonly replacePid: Statement<Record<string, never>, [number, number]>;
}

function prepareStatements(database: Database): EpisodeStatements {
  return {
    insertEpisode: database.query<
      Record<string, never>,
      [number, string, string | null, string, number, string | null, number, string]
    >(
      "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, scope, started_at, labels) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    stampEpisode: database.query<
      Record<string, never>,
      [number, string, number | null, string | null, string | null, number]
    >(
      "UPDATE episodes SET ended_at = ?, end_reason = ?, exit_code = ?, exit_signal = ?, truncation_cause = ? WHERE id = ? AND end_reason IS NULL",
    ),
    selectOpen: database.query<EpisodeRow, []>(
      "SELECT id, seat, label, provider, pid, scope, started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason, exit_code AS exitCode, exit_signal AS exitSignal, truncation_cause AS truncationCause, labels FROM episodes WHERE end_reason IS NULL ORDER BY id ASC",
    ),
    // Match migration 5’s partial index: a label is unique only among open episodes.
    selectLabel: database.query<{ id: number }, [string]>(
      "SELECT id FROM episodes WHERE label = ? AND end_reason IS NULL LIMIT 1",
    ),
    selectEpisode: database.query<EpisodeRow, [number]>(
      "SELECT id, seat, label, provider, pid, scope, started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason, exit_code AS exitCode, exit_signal AS exitSignal, truncation_cause AS truncationCause, labels FROM episodes WHERE id = ?",
    ),
    // The few episodes a drain stamped, each kept only when no later episode of its seat opened. The
    // later one is looked for by rowid from the drained one on, so no index on the seat is needed.
    selectShutDownSince: database.query<{ seat: string }, [number]>(
      "SELECT drained.seat AS seat FROM episodes AS drained WHERE drained.end_reason = 'daemon_shutdown' AND drained.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > drained.id AND later.seat = drained.seat) ORDER BY drained.id ASC",
    ),
    // The same look for any end a stop can cause: every one but a kill the fleet asked for and a failed spawn.
    selectEndedSince: database.query<{ seat: string }, [number]>(
      "SELECT ended.seat AS seat FROM episodes AS ended WHERE ended.end_reason NOT IN ('killed', 'spawn_failed') AND ended.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > ended.id AND later.seat = ended.seat) ORDER BY ended.id ASC",
    ),
    selectRebootableSince: database.query<{ seat: string }, [number]>(
      "SELECT interrupted.seat AS seat FROM episodes AS interrupted WHERE (interrupted.end_reason IS NULL OR (interrupted.ended_at >= ? AND (interrupted.end_reason IN ('daemon_shutdown', 'fault_truncated') OR (interrupted.end_reason = 'signaled' AND interrupted.exit_signal IN ('SIGHUP', 'SIGTERM'))))) AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > interrupted.id AND later.seat = interrupted.seat) ORDER BY interrupted.id ASC",
    ),
    selectLatest: database.query<EpisodeRow & { readonly bootId: string | null }, [string]>(
      "SELECT id, seat, label, provider, pid, scope, started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason, exit_code AS exitCode, exit_signal AS exitSignal, truncation_cause AS truncationCause, labels, (SELECT boot_id FROM daemon_runs WHERE id = episodes.daemon_run_id) AS bootId FROM episodes WHERE seat = ? ORDER BY id DESC LIMIT 1",
    ),
    // The seat's episodes since its newest one of another process, all of them this process's: the earliest start.
    selectProcessStart: database.query<{ startedAt: number | null }, [string, number, string | null]>(
      "SELECT MIN(started_at) AS startedAt FROM episodes WHERE seat = ?1 AND id > COALESCE((SELECT MAX(id) FROM episodes WHERE seat = ?1 AND (pid IS NOT ?2 OR scope IS NOT ?3)), 0)",
    ),
    renameSeat: database.query<Record<string, never>, [string, number]>(
      "UPDATE episodes SET seat = ? WHERE id = ?",
    ),
    replacePid: database.query<Record<string, never>, [number, number]>(
      "UPDATE episodes SET pid = ? WHERE id = ?",
    ),
  };
}

/**
 * The `labels` cell as the map the spawn stamped. A cell that is not an object of strings is a row
 * this repository did not write, and it fails loudly rather than hand back labels nobody stamped.
 */
function readLabels(row: EpisodeRow): LabelMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.labels);
  } catch (error) {
    throw new Error(`episode ${row.id} has labels that are not valid JSON`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`episode ${row.id} has labels that are not an object`);
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`episode ${row.id} has a label that is not a string`);
    }
    entries.push([key, value]);
  }
  // fromEntries defines each key as an own property, so a `__proto__` label stays a label.
  return Object.fromEntries(entries);
}

function readExit(row: EpisodeRow): SeatExit | undefined {
  // An exit with neither dimension reads back as no exit; the contract never stamps one.
  if (row.exitCode === null && row.exitSignal === null) {
    return undefined;
  }
  return { code: row.exitCode ?? undefined, signal: row.exitSignal ?? undefined };
}

function readTerminal(row: EpisodeRow): TerminalStamp | undefined {
  if (row.endReason === null || row.endedAt === null) {
    return undefined;
  }
  const reason = END_REASON_ENDS.get(row.endReason);
  if (reason === undefined) {
    throw new Error(`episode ${row.id} has an unknown end_reason: ${row.endReason}`);
  }
  return {
    reason,
    at: row.endedAt,
    exit: readExit(row),
    cause: row.truncationCause ?? undefined,
  };
}

function readPid(row: EpisodeRow): number {
  // The port always writes a pid on open; a NULL here is a row this repository did not write.
  if (row.pid === null) {
    throw new Error(`episode ${row.id} has no pid`);
  }
  return row.pid;
}

function readScope(row: EpisodeRow): ScopeName | undefined {
  if (row.scope === null) {
    return undefined;
  }
  return readScopeName(row.scope);
}

function toOpenEpisode(row: EpisodeRow): OpenEpisode {
  return {
    id: mintEpisodeId(row.id),
    seat: readSeatName(row.seat),
    label: row.label ?? undefined,
    startedAt: row.startedAt,
  };
}

function toLatestEpisode(
  row: (EpisodeRow & { readonly bootId: string | null }) | null,
): (StoredEpisode & { readonly bootId: string | undefined }) | undefined {
  if (row === null) {
    return undefined;
  }
  return { ...toStoredEpisode(row), bootId: row.bootId ?? undefined };
}

function toOptionalEpisode(row: EpisodeRow | null): StoredEpisode | undefined {
  if (row === null) {
    return undefined;
  }
  return toStoredEpisode(row);
}

function toStoredEpisode(row: EpisodeRow): StoredEpisode {
  return {
    id: mintEpisodeId(row.id),
    seat: readSeatName(row.seat),
    label: row.label ?? undefined,
    provider: row.provider,
    pid: readPid(row),
    scope: readScope(row),
    startedAt: row.startedAt,
    labels: readLabels(row),
    terminal: readTerminal(row),
  };
}

/**
 * Episodes and their terminal stamps in `seatd.db`, table `episodes`
 * (08-repositories-and-storage.md). The port carries no daemon run, but the schema needs one.
 * The run is read at each open through `daemonRun`, because the daemon records its run during
 * startup recovery, after this repository is constructed; composition captures the started run
 * and answers it here.
 */
export function createEpisodeRepositorySqlite(options: {
  readonly database: Database;
  daemonRun(): DaemonRunId;
}): EpisodeRepository {
  const { database, daemonRun } = options;
  const statements = prepareStatements(database);
  const { insertEpisode, stampEpisode, selectOpen, selectLabel, selectEpisode, selectShutDownSince } =
    statements;

  return {
    open: (episode: NewEpisode): EpisodeId => {
      const written = insertEpisode.run(
        daemonRun(),
        episode.seat,
        episode.label ?? null,
        episode.provider,
        episode.pid,
        episode.scope ?? null,
        episode.startedAt,
        JSON.stringify(episode.labels),
      );
      return mintEpisodeId(written.lastInsertRowid);
    },
    stampTerminal: (id: EpisodeId, stamp: TerminalStamp): boolean => {
      const written = stampEpisode.run(
        stamp.at,
        END_REASON_NAMES[stamp.reason],
        stamp.exit?.code ?? null,
        stamp.exit?.signal ?? null,
        stamp.cause ?? null,
        id,
      );
      return written.changes === 1;
    },
    listOpen: (): readonly OpenEpisode[] => selectOpen.all().map(toOpenEpisode),
    hasLabel: (label: string): boolean => selectLabel.get(label) !== null,
    get: (id: EpisodeId): StoredEpisode | undefined => toOptionalEpisode(selectEpisode.get(id)),
    latestOf: (seat: SeatName): ReturnType<EpisodeRepository["latestOf"]> =>
      toLatestEpisode(statements.selectLatest.get(seat)),
    latestEndOf: (seat: SeatName): EpisodeEnd | undefined => {
      const endReason = statements.selectLatest.get(seat)?.endReason;
      return END_REASON_ENDS.get(endReason ?? "");
    },
    processStartOf: (seat: SeatName, process: Pick<NewEpisode, "pid" | "scope">): number | undefined =>
      statements.selectProcessStart.get(seat, process.pid, process.scope ?? null)?.startedAt ?? undefined,
    listShutDownSince: (at: number): readonly SeatName[] =>
      selectShutDownSince.all(at).map((row) => readSeatName(row.seat)),
    listEndedSince: (at: number): readonly SeatName[] =>
      statements.selectEndedSince.all(at).map((row) => readSeatName(row.seat)),
    listRebootableSince: (at: number): readonly SeatName[] =>
      statements.selectRebootableSince.all(at).map((row) => readSeatName(row.seat)),
    renameSeat: (id: EpisodeId, seat: SeatName): void => {
      statements.renameSeat.run(seat, id);
    },
    replacePid: (id: EpisodeId, pid: number): void => {
      statements.replacePid.run(pid, id);
    },
  };
}
