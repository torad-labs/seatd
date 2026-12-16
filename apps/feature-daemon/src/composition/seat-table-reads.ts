import type { KnownSeatProcess } from "#adapters/transcripts/transcript.adapter.ts";
import type { EpisodeRepository, StoredEpisode } from "#features/seats/episode.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatProcessLog } from "./seat-process-log.ts";

/*
 * What the seat table is read from (seat-reading.ts): each seat's open episodes, and the seat processes the log
 * knows. Every row asks for both, so a table asked of the stores row by row cost a query per seat and a listing of
 * the log per row, and the reader is sent a table with every batch that reads a transcript. While a table is built,
 * each ask is answered from one read of each, taken as the build begins; outside a build they reach the stores as
 * before. A build runs in one turn of the event loop, so nothing writes either between that read and the table's
 * last row, and the next build reads them again.
 */

interface BuildRead {
  readonly openBySeat: Map<SeatName, StoredEpisode[]>;
  readonly known: readonly KnownSeatProcess[];
}

interface TableReads {
  /** The seat's open episodes: from the build's one read while a table is built, from the store otherwise. */
  readonly episodes: Pick<EpisodeRepository, "openOf">;
  /** The seat processes the log knows: from the build's one listing while a table is built, the log's otherwise. */
  knownProcesses(): readonly KnownSeatProcess[];
  /** Builds a table with one read of each; a build inside another uses the outer one's. */
  once<Value>(build: () => Value): Value;
}

function readBoth(log: Pick<SeatProcessLog, "episodes" | "list">): BuildRead {
  const openBySeat = new Map<SeatName, StoredEpisode[]>();
  for (const episode of log.episodes.listOpenEpisodes()) {
    const seatEpisodes = openBySeat.get(episode.seat);
    if (seatEpisodes === undefined) {
      openBySeat.set(episode.seat, [episode]);
    } else {
      seatEpisodes.push(episode);
    }
  }
  return { openBySeat, known: log.list() };
}

/** The seat table's reads over the log and the episode store it writes through. */
function createTableReads(log: Pick<SeatProcessLog, "episodes" | "list">): TableReads {
  const building: { read: BuildRead | undefined } = { read: undefined };
  return {
    episodes: {
      openOf: (seat: SeatName): readonly StoredEpisode[] => {
        if (building.read === undefined) {
          return log.episodes.openOf(seat);
        }
        return building.read.openBySeat.get(seat) ?? [];
      },
    },
    knownProcesses: (): readonly KnownSeatProcess[] => building.read?.known ?? log.list(),
    once: <Value>(build: () => Value): Value => {
      if (building.read !== undefined) {
        return build();
      }
      building.read = readBoth(log);
      try {
        return build();
      } finally {
        building.read = undefined;
      }
    },
  };
}

export type { TableReads };
export { createTableReads };
