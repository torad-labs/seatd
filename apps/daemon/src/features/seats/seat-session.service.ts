import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";

/**
 * The session `episode` belongs to: the episode its pipe process began in, which every episode a registration again
 * opens after a restart names as its `pipeOrigin`, or the episode itself.
 */
function sessionOfEpisode(core: SeatCore, episode: EpisodeId): EpisodeId {
  return core.deps.episodes.get(episode)?.pipeOrigin ?? episode;
}

/**
 * The episode whose session `seat` runs: its process's, or, while no process is registered, the newest episode when
 * it is still open or a planned stop or a crash truncated it with no exit seen, as its launcher may yet register
 * that process again (`episodeStart` continues exactly that one).
 */
function sessionEpisodeOf(core: SeatCore, seat: SeatName): EpisodeId | undefined {
  const running = core.deps.registry.get(seat)?.episode;
  if (running !== undefined) {
    return running;
  }
  const latest = core.deps.episodes.latestOf(seat);
  const end = latest?.terminal;
  if (end === undefined || (end.reason === "faultTruncated" && end.exit === undefined)) {
    return latest?.id;
  }
  return undefined;
}

/**
 * The session a message sent to `seat` now is sent to: the session of the episode it is pinned to, or the one the
 * seat runs or waits for its launcher to register again. Undefined when the seat has none.
 */
function sessionSentTo(
  core: SeatCore,
  sent: { readonly seat: SeatName; readonly pinned: EpisodeId | undefined },
): EpisodeId | undefined {
  const episode = sent.pinned ?? sessionEpisodeOf(core, sent.seat);
  if (episode === undefined) {
    return undefined;
  }
  return sessionOfEpisode(core, episode);
}

export { sessionOfEpisode, sessionSentTo };
