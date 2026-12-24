import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import type { OpenEpisode, StoredEpisode, TerminalStamp } from "#features/seats/episode.repository.ts";
import type { EpisodeEnd, SeatExit } from "#features/seats/seat.types.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { parseSeatKind, parseSeatTags } from "#kernel/seat-classification.ts";
import { mintEpisodeId, readScopeName, readSeatName } from "./row-values.policy.ts";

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

const EPISODE_COLUMNS =
  "id, seat, label, provider, pid, leader_start AS leaderStart, scope, started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason, exit_code AS exitCode, exit_signal AS exitSignal, truncation_cause AS truncationCause, labels, pipe_origin AS pipeOrigin, seat_kind AS seatKind, is_ephemeral AS isEphemeral, seat_tags AS seatTags";

interface EpisodeRow {
  readonly pipeOrigin: number | null;
  readonly id: number;
  readonly seat: string;
  readonly label: string | null;
  readonly provider: string;
  readonly pid: number | null;
  readonly leaderStart: string | null;
  readonly scope: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly endReason: string | null;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly truncationCause: string | null;
  readonly labels: string;
  readonly seatKind: string;
  readonly isEphemeral: number;
  readonly seatTags: string;
}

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
  return Object.fromEntries(entries);
}

function readExit(row: EpisodeRow): SeatExit | undefined {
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
  if (row.pid === null) {
    throw new Error(`episode ${row.id} has no pid`);
  }
  return row.pid;
}

function readLeaderStart(row: EpisodeRow): ProcessStart | undefined {
  if (row.leaderStart === null) {
    return undefined;
  }
  const start = parseProcessStart(row.leaderStart);
  if (start === undefined) {
    throw new Error(`episode ${row.id} has a leader_start that is not a process start: ${row.leaderStart}`);
  }
  return start;
}

function readScope(row: EpisodeRow): ScopeName | undefined {
  if (row.scope === null) {
    return undefined;
  }
  return readScopeName(row.scope);
}

function readClassification(row: EpisodeRow): Pick<StoredEpisode, "kind" | "isEphemeral" | "tags"> {
  const kind = parseSeatKind(row.seatKind);
  if (!kind.ok) {
    throw new Error(`episode ${row.id} has an invalid seat_kind`);
  }
  if (row.isEphemeral !== 0 && row.isEphemeral !== 1) {
    throw new Error(`episode ${row.id} has an invalid is_ephemeral`);
  }
  let parsedTags: unknown;
  try {
    parsedTags = JSON.parse(row.seatTags);
  } catch (error) {
    throw new Error(`episode ${row.id} has seat_tags that are not valid JSON`, { cause: error });
  }
  const tags = parseSeatTags(parsedTags);
  if (!tags.ok) {
    throw new Error(`episode ${row.id} has invalid seat_tags: ${tags.error}`);
  }
  return { kind: kind.value, isEphemeral: row.isEphemeral === 1, tags: tags.value };
}

function toOpenEpisode(row: EpisodeRow): OpenEpisode {
  return {
    id: mintEpisodeId(row.id),
    seat: readSeatName(row.seat),
    label: row.label ?? undefined,
    startedAt: row.startedAt,
  };
}

function toStoredEpisode(row: EpisodeRow): StoredEpisode {
  return {
    id: mintEpisodeId(row.id),
    seat: readSeatName(row.seat),
    label: row.label ?? undefined,
    provider: row.provider,
    ...(row.pipeOrigin !== null && { pipeOrigin: mintEpisodeId(row.pipeOrigin) }),
    pid: readPid(row),
    leaderStart: readLeaderStart(row),
    scope: readScope(row),
    startedAt: row.startedAt,
    labels: readLabels(row),
    ...readClassification(row),
    terminal: readTerminal(row),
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

export type { EpisodeRow };
export {
  END_REASON_ENDS,
  EPISODE_COLUMNS,
  toLatestEpisode,
  toOpenEpisode,
  toOptionalEpisode,
  toStoredEpisode,
};
