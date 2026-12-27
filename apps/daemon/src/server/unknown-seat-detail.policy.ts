import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { SeatEnd } from "@seatd/protocol/seat-end";
import type { ExitedSeatFacts } from "#features/seats/seat.service.ts";
import type { EpisodeEnd } from "#features/seats/seat.types.ts";
import { isoTimeOf } from "#kernel/iso-time.ts";

/*
 * Enriches `UNKNOWN_SEAT` refusals with recorded exit facts (`exited ... ago at <ISO>`) and live seats sharing the
 * target's prefix (`live with prefix '<prefix>': ...`), while leaving refusals unchanged on empty fleets so callers
 * and tests with no exit history or prefix matches see the canonical reason.
 */

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const MIN_PREFIX_CHARS = 2;
const MIN_ROLE_SUFFIX_SEGMENTS = 3;
const MAX_SHOWN_LIVE_SEATS = 8;
const DIGITS_PATTERN = /^\d+$/u;
const ROLE_SEGMENTS: ReadonlySet<string> = new Set(["worker", "helper", "runner", "member", "agent"]);
const UNKNOWN_TARGET_REASON = /^(?:unknown seat|no screen for seat): (?<seat>.+)$/u;

interface UnknownSeatContext {
  readonly failure: WireFailure;
  readonly rawTarget: string;
  readonly nowMs: number;
  readonly exited: ExitedSeatFacts | undefined;
  readonly liveNames: readonly string[];
  readonly isLiveSeat: boolean;
  readonly isLivePipeSeat: boolean;
}

function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / MS_PER_SECOND);
  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  if (totalMinutes < MINUTES_PER_HOUR) {
    return `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  return `${hours}h ${minutes}m`;
}

type EndReasonLabel = "killed" | "spawn failed" | "daemon shutdown" | "interrupted" | "exited";

function endReasonWords(reason: EpisodeEnd): EndReasonLabel {
  switch (reason) {
    case "killed":
      return "killed";
    case "spawnFailed":
      return "spawn failed";
    case "daemonShutdown":
      return "daemon shutdown";
    case "faultTruncated":
      return "interrupted";
    case "natural":
    case "signaled":
      return "exited";
    default: {
      const unreachable: never = reason;
      throw new Error(`unhandled episode end: ${String(unreachable)}`);
    }
  }
}

function outcomeWords(exited: ExitedSeatFacts): string | undefined {
  if (exited.endReason === "killed") {
    return "killed";
  }
  if (exited.exit?.signal !== undefined) {
    return `signal ${exited.exit.signal}`;
  }
  if (exited.exit?.code !== undefined) {
    return `exit ${exited.exit.code}`;
  }
  if (exited.endReason !== undefined) {
    return endReasonWords(exited.endReason);
  }
  return undefined;
}

function exitedClauseOf(
  exited: ExitedSeatFacts,
  options: { readonly nowMs: number; readonly reasonTarget: string },
): string {
  const parts: string[] = [];
  if (exited.isSeatId && options.reasonTarget !== exited.seat) {
    parts.push(`was ${exited.seat}`);
  }
  if (exited.endedAt === undefined) {
    parts.push("exited");
  } else {
    const elapsed = formatElapsed(options.nowMs - exited.endedAt);
    parts.push(`exited ${elapsed} ago at ${isoTimeOf(exited.endedAt)}`);
  }
  const outcome = outcomeWords(exited);
  if (outcome !== undefined) {
    parts.push(outcome);
  }
  return parts.join(", ");
}

/** How the seat ended, as the fields a refusal carries beside its sentence: only what the daemon recorded. */
function seatEndOf(exited: ExitedSeatFacts): SeatEnd {
  return {
    exitCode: exited.exit?.code,
    signal: exited.exit?.signal,
    end: exited.endReason,
    endedAt: exited.endedAt,
  };
}

function candidatePrefixesOf(searchName: string): readonly string[] {
  const candidates: string[] = [];
  if (searchName.length >= MIN_PREFIX_CHARS) {
    candidates.push(`${searchName}-`);
  }
  const segments = searchName.split("-");
  if (segments.length < 2) {
    return candidates;
  }
  let startCount = segments.length - 1;
  const last = segments.at(-1) ?? "";
  const penultimate = segments.at(-2) ?? "";
  if (
    segments.length >= MIN_ROLE_SUFFIX_SEGMENTS &&
    DIGITS_PATTERN.test(last) &&
    ROLE_SEGMENTS.has(penultimate)
  ) {
    startCount = segments.length - 2;
  }
  for (let count = startCount; count >= 1; count -= 1) {
    const stem = segments.slice(0, count).join("-");
    if (stem.length >= MIN_PREFIX_CHARS) {
      candidates.push(`${stem}-`);
    }
  }
  return candidates;
}

function compareText(left: string, right: string): -1 | 0 | 1 {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function livePrefixClauseOf(searchName: string, liveNames: readonly string[]): string | undefined {
  const uniqueLive = [...new Set(liveNames)].filter((name) => name !== searchName).sort(compareText);
  if (uniqueLive.length === 0) {
    return undefined;
  }
  for (const prefix of candidatePrefixesOf(searchName)) {
    const matching = uniqueLive.filter((name) => name.startsWith(prefix));
    if (matching.length > 0) {
      const shown = matching.slice(0, MAX_SHOWN_LIVE_SEATS);
      const remaining = matching.length - shown.length;
      if (remaining > 0) {
        return `live with prefix '${prefix}': ${shown.join(", ")} (+${remaining} more)`;
      }
      return `live with prefix '${prefix}': ${shown.join(", ")}`;
    }
  }
  return undefined;
}

/** Extracts `<seat>` from `unknown seat: <seat>` or `no screen for seat: <seat>` when `targetArgument` is absent. */
function targetInUnknownSeatReason(reason: string): string {
  return UNKNOWN_TARGET_REASON.exec(reason)?.groups?.seat ?? "";
}

/** Appends exit history and live prefix matches to `UNKNOWN_SEAT` when available. */
function enrichUnknownSeatFailure(context: UnknownSeatContext): WireFailure {
  const { failure, rawTarget, nowMs, exited, liveNames, isLiveSeat, isLivePipeSeat } = context;
  if (rawTarget.length === 0 || failure.code !== "UNKNOWN_SEAT") {
    return failure;
  }
  const reasonTarget = targetInUnknownSeatReason(failure.reason);
  if (isLivePipeSeat) {
    if (reasonTarget.length > 0) {
      return {
        code: "UNKNOWN_SEAT",
        reason: `${failure.reason} (pipe seat is live and has no terminal screen; use status)`,
      };
    }
    return failure;
  }
  if (isLiveSeat) {
    return failure;
  }
  const clauses: string[] = [];
  if (exited !== undefined) {
    clauses.push(exitedClauseOf(exited, { nowMs, reasonTarget }));
  }
  const searchName = exited?.seat ?? rawTarget;
  const prefixClause = livePrefixClauseOf(searchName, liveNames);
  if (prefixClause !== undefined) {
    clauses.push(prefixClause);
  }
  if (clauses.length === 0) {
    return failure;
  }
  const reason = `${failure.reason} (${clauses.join("; ")})`;
  if (exited === undefined) {
    return { code: "UNKNOWN_SEAT", reason };
  }
  return { code: "UNKNOWN_SEAT", reason, ended: seatEndOf(exited) };
}

export type { UnknownSeatContext };
export { enrichUnknownSeatFailure, targetInUnknownSeatReason };
