import type { EpisodeId } from "./episode-id.ts";

/*
 * Stable episode-scoped seat identifiers (`seat_<episode>`), accepted wherever a seat name is while that generation
 * lives and preserved across live seat renames and daemon restarts.
 */

const SEAT_ID_PATTERN = /^seat_(?<digits>[1-9]\d*)$/u;

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isSafeInteger(value) && value >= 1;
}

/** Formats an episode row id as its stable `seat_<episode>` target string. */
export function formatSeatId(episode: EpisodeId): string {
  return `seat_${episode}`;
}

/** Parses a `seat_<positive-integer>` target into its `EpisodeId`, or `undefined` for any other spelling. */
export function parseSeatId(raw: string): EpisodeId | undefined {
  const digits = SEAT_ID_PATTERN.exec(raw)?.groups?.digits;
  if (digits === undefined) {
    return undefined;
  }
  const parsed = Number(digits);
  if (!isEpisodeId(parsed)) {
    return undefined;
  }
  return parsed;
}

/**
 * The `episode` field a launch reply carries for the run it started, as its `seat_<episode>` id, or no field when the
 * launch recorded no run. It follows the core's other keys, before any extension's.
 */
export function launchedEpisodeField(episode: EpisodeId | undefined): { readonly episode?: string } {
  if (episode === undefined) {
    return {};
  }
  return { episode: formatSeatId(episode) };
}
