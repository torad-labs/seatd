import type { EpisodeId } from "#kernel/episode-id.ts";
import { classificationOf } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, StoredEpisode, TerminalStamp } from "./episode.repository.ts";
import type { EpisodeEnd } from "./seat.types.ts";
import type { MemoryCheckpoints } from "./seat-storage.memory.ts";

/** The ends a stop never causes: a kill the fleet asked for, and a spawn that never ran. */
const DELIBERATE_ENDS: ReadonlySet<EpisodeEnd> = new Set(["killed", "spawnFailed"]);

/** Whether a stamp ended its episode at or after `at` by something a stop can cause. */
function isStopEndSince(stamp: TerminalStamp | undefined, at: number): boolean {
  return stamp !== undefined && stamp.at >= at && !DELIBERATE_ENDS.has(stamp.reason);
}

function isRebootableSince(stamp: TerminalStamp | undefined, at: number): boolean {
  if (stamp === undefined) {
    return true;
  }
  if (stamp.at < at) {
    return false;
  }
  if (stamp.reason === "daemonShutdown" || stamp.reason === "faultTruncated") {
    return true;
  }
  return stamp.reason === "signaled" && (stamp.exit?.signal === "SIGHUP" || stamp.exit?.signal === "SIGTERM");
}

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

/** Each seat's newest episode, in the order those episodes opened. */
function newestPerSeat(episodes: ReadonlyMap<EpisodeId, StoredEpisode>): readonly StoredEpisode[] {
  const newest = new Map<SeatName, StoredEpisode>();
  for (const episode of episodes.values()) {
    newest.delete(episode.seat);
    newest.set(episode.seat, episode);
  }
  return [...newest.values()];
}

/** The earliest start of the seat's episodes since its newest one of another process, all of them this one's. */
function processStartIn(
  episodes: ReadonlyMap<EpisodeId, StoredEpisode>,
  process: Pick<NewEpisode, "seat" | "pid" | "scope">,
): number | undefined {
  let start: number | undefined;
  for (const episode of [...episodes.values()].filter((stored) => stored.seat === process.seat)) {
    if (episode.pid === process.pid && episode.scope === process.scope) {
      start = Math.min(start ?? episode.startedAt, episode.startedAt);
    } else {
      start = undefined;
    }
  }
  return start;
}

function isLabelOpen(episodes: ReadonlyMap<EpisodeId, StoredEpisode>, label: string): boolean {
  return [...episodes.values()].some((episode) => episode.label === label && episode.terminal === undefined);
}

function checkpointEpisodes(
  episodes: Map<EpisodeId, StoredEpisode>,
  counter: { lastId: number },
): () => void {
  const saved = new Map(episodes);
  const savedLastId = counter.lastId;
  return (): void => {
    episodes.clear();
    for (const [id, episode] of saved) {
      episodes.set(id, episode);
    }
    counter.lastId = savedLastId;
  };
}

function updateEpisode(
  episodes: Map<EpisodeId, StoredEpisode>,
  id: EpisodeId,
  patch: Partial<Pick<StoredEpisode, "seat" | "pid" | "leaderStart">>,
): void {
  const episode = episodes.get(id);
  if (episode !== undefined) {
    episodes.set(id, { ...episode, ...patch });
  }
}

function openEpisodeIn(
  episodes: Map<EpisodeId, StoredEpisode>,
  counter: { lastId: number },
  episode: NewEpisode,
): EpisodeId {
  if (episode.label !== undefined && isLabelOpen(episodes, episode.label)) {
    throw new Error(`episode label already used: ${episode.label}`);
  }
  counter.lastId += 1;
  const id = counter.lastId;
  if (!isEpisodeId(id)) {
    throw new Error(`not an episode id: ${id}`);
  }
  const { kind, isEphemeral, tags } = classificationOf(episode);
  episodes.set(id, { ...episode, kind, isEphemeral, tags, id, terminal: undefined });
  return id;
}

/**
 * Episodes in memory, for tests and the test root. The SQLite adapter keeps them across restarts.
 * The memory seat storage's transaction undoes its writes through `checkpoint`.
 */
export function createEpisodeRepositoryMemory(): EpisodeRepository & MemoryCheckpoints {
  const episodes = new Map<EpisodeId, StoredEpisode>();
  const counter = { lastId: 0 };
  return {
    open: (episode: NewEpisode): EpisodeId => openEpisodeIn(episodes, counter, episode),
    stampTerminal: (id: EpisodeId, stamp: TerminalStamp): boolean => {
      const episode = episodes.get(id);
      if (episode === undefined || episode.terminal !== undefined) {
        return false;
      }
      episodes.set(id, { ...episode, terminal: stamp });
      return true;
    },
    listOpen: () =>
      [...episodes.values()]
        .filter((episode) => episode.terminal === undefined)
        .map(({ id, seat, label, startedAt }) => ({ id, seat, label, startedAt })),
    listOpenEpisodes: () => [...episodes.values()].filter((episode) => episode.terminal === undefined),
    openOf: (seat: SeatName): readonly StoredEpisode[] =>
      [...episodes.values()].filter((episode) => episode.terminal === undefined && episode.seat === seat),
    hasLabel: (label: string): boolean => isLabelOpen(episodes, label),
    get: (id: EpisodeId): StoredEpisode | undefined => episodes.get(id),
    latestOf: (seat: SeatName): StoredEpisode | undefined =>
      newestPerSeat(episodes).find((episode) => episode.seat === seat),
    latestAdoptionOf: (origin: EpisodeId): StoredEpisode | undefined =>
      [...episodes.values()].findLast((episode) => episode.pipeOrigin === origin),
    latestLabeled: (label: string): StoredEpisode | undefined =>
      [...episodes.values()].findLast((episode) => episode.label === label),
    latestEndOf: (seat: SeatName): EpisodeEnd | undefined =>
      newestPerSeat(episodes).find((episode) => episode.seat === seat)?.terminal?.reason,
    processStartOf: (seat: SeatName, process: Pick<NewEpisode, "pid" | "scope">): number | undefined =>
      processStartIn(episodes, { ...process, seat }),
    listShutDownSince: (at: number): readonly SeatName[] =>
      newestPerSeat(episodes)
        .filter((episode) => episode.terminal?.reason === "daemonShutdown" && episode.terminal.at >= at)
        .map((episode) => episode.seat),
    listEndedSince: (at: number): readonly SeatName[] =>
      newestPerSeat(episodes)
        .filter((episode) => isStopEndSince(episode.terminal, at))
        .map((episode) => episode.seat),
    listRebootableSince: (at: number): readonly SeatName[] =>
      newestPerSeat(episodes)
        .filter((episode) => isRebootableSince(episode.terminal, at))
        .map((episode) => episode.seat),
    renameSeat: (id: EpisodeId, seat: SeatName): void => updateEpisode(episodes, id, { seat }),
    replaceProcess: (
      id: EpisodeId,
      { pid, leaderStart }: Parameters<EpisodeRepository["replaceProcess"]>[1],
    ): void => updateEpisode(episodes, id, { pid, leaderStart }),
    checkpoint: () => checkpointEpisodes(episodes, counter),
  };
}
