import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { hasAmbiguousSeatId, seatKeyOf, seatNameOf, seatOfEpisodeId } from "./seat-names.service.ts";
import { isSeatAlive } from "./seat-queries.service.ts";
import type { ExitedSeatFacts } from "./seat-service-deps.port.ts";
import { exitOf, hasExited } from "./seat-state-view.policy.ts";

/*
 * Recorded exit facts for a seat name or `seat_<episode>` id whose generation is no longer running.
 */

function exitedEpisodeFacts(core: SeatCore, episodeId: EpisodeId): ExitedSeatFacts | undefined {
  const reached = seatOfEpisodeId(core, episodeId);
  if (reached !== undefined && isSeatAlive(core, reached)) {
    return undefined;
  }
  const stored = core.deps.episodes.get(episodeId);
  if (stored === undefined) {
    return undefined;
  }
  const record = core.deps.registry.get(stored.seat);
  let registryExit: ExitedSeatFacts["exit"];
  if (record?.episode === episodeId && hasExited(record.state)) {
    registryExit = exitOf(record.state);
  }
  return {
    seat: seatNameOf(core, stored.seat),
    endedAt: stored.terminal?.at,
    endReason: stored.terminal?.reason,
    exit: stored.terminal?.exit ?? registryExit,
    isSeatId: true,
  };
}

/** Recorded exit facts for a seat name or `seat_<episode>` id whose generation is no longer running. */
export function exitedSeatFacts(core: SeatCore, target: string): ExitedSeatFacts | undefined {
  const parsed = parseSeatName(target);
  if (parsed.ok && hasAmbiguousSeatId(core, parsed.value)) {
    return undefined;
  }
  const episodeId = parseSeatId(target);
  if (episodeId !== undefined) {
    return exitedEpisodeFacts(core, episodeId);
  }
  if (!parsed.ok) {
    return undefined;
  }
  const key = seatKeyOf(core, parsed.value);
  if (isSeatAlive(core, key)) {
    return undefined;
  }
  const stored = core.deps.episodes.latestOf(key) ?? core.deps.episodes.latestOf(parsed.value);
  if (stored?.terminal !== undefined) {
    return {
      seat: parsed.value,
      endedAt: stored.terminal.at,
      endReason: stored.terminal.reason,
      exit: stored.terminal.exit,
      isSeatId: false,
    };
  }
  const record = core.deps.registry.get(key);
  if (record !== undefined && hasExited(record.state)) {
    return {
      seat: parsed.value,
      endedAt: undefined,
      endReason: undefined,
      exit: exitOf(record.state),
      isSeatId: false,
    };
  }
  return undefined;
}
