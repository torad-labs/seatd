import { describe, expect, test } from "bun:test";
import { NO_LABELS } from "#kernel/label-map.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "./episode.repository.ts";

/*
 * Every seat's open episodes in one read (EpisodeRepository.listOpenEpisodes), as each store answers it: the same
 * episodes, in full, that asking each seat for its own would give, and none that was stamped.
 */

/** When the tests' episodes start, one after another. */
const FIRST_START = 1000;
const SECOND_START = 1001;
const THIRD_START = 1002;
const KILLED: TerminalStamp = { reason: "killed", at: 2000, exit: undefined, cause: undefined };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

function episodeOf(raw: string, startedAt: number): NewEpisode {
  return {
    seat: seatNamed(raw),
    label: undefined,
    provider: "/usr/bin/claude",
    pid: 4242,
    scope: undefined,
    startedAt,
    labels: NO_LABELS,
  };
}

export function runOpenEpisodesContract(name: string, create: () => EpisodeRepository): void {
  describe(`${name}: every seat's open episodes in one read`, () => {
    test("are each seat's own open episodes, in full, oldest first", () => {
      const repository = create();
      repository.open(episodeOf("eli-1", FIRST_START));
      repository.open(episodeOf("eli-2", SECOND_START));
      repository.open(episodeOf("eli-1", THIRD_START));
      const bySeat = ["eli-1", "eli-2"].flatMap((seat) => repository.openOf(seatNamed(seat)));
      expect(repository.listOpenEpisodes()).toEqual(bySeat.toSorted((one, other) => one.id - other.id));
    });

    test("leave out a stamped episode", () => {
      const repository = create();
      const stamped = repository.open(episodeOf("eli-1", FIRST_START));
      const open = repository.open(episodeOf("eli-2", SECOND_START));
      repository.stampTerminal(stamped, KILLED);
      expect(repository.listOpenEpisodes().map((episode) => episode.id)).toEqual([open]);
      expect(repository.listOpenEpisodes()).toEqual(repository.openOf(seatNamed("eli-2")));
    });
  });
}
