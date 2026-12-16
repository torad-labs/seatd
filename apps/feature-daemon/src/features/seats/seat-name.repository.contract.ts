import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SeatNameRepository, StoredSeatName } from "./seat-name.repository.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

function episode(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`not an episode id: ${value}`);
  }
  return value;
}

/** A terminal seat's rename: the holder hands the seat to the next daemon. */
function held(seat: string, name: string, id: number): StoredSeatName {
  return { seat: seatNamed(seat), name: seatNamed(name), episode: episode(id), isPipe: false };
}

/** The renames of running seats, as every store of them keeps them for the next daemon (33-session-names.md). */
export function runSeatNameRepositoryContract(label: string, make: () => SeatNameRepository): void {
  describe(`${label} keeps the renames of running seats`, () => {
    test("keeps each running seat's rename by the name it was launched under, oldest first", () => {
      const names = make();
      names.put(held("eli-1", "seatd-dev-composer", 1));
      names.put(held("eli-2", "seatd-dev-perf", 2));
      expect(names.list()).toEqual([
        held("eli-1", "seatd-dev-composer", 1),
        held("eli-2", "seatd-dev-perf", 2),
      ]);
    });

    test("keeps a pipe seat's rename as one its caller registers the process again for", () => {
      const names = make();
      names.put({ ...held("desk", "desk-reviews", 1), isPipe: true });
      names.put(held("eli-1", "seatd-dev-composer", 2));
      expect(names.list().map((entry) => [entry.seat, entry.isPipe])).toEqual([
        [seatNamed("desk"), true],
        [seatNamed("eli-1"), false],
      ]);
    });

    test("a second rename of the same seat replaces the first, and a removed one is gone", () => {
      const names = make();
      names.put(held("eli-1", "seatd-dev-composer", 1));
      names.put(held("eli-1", "seatd-dev-composer-fix", 1));
      expect(names.list()).toEqual([held("eli-1", "seatd-dev-composer-fix", 1)]);
      names.remove(seatNamed("eli-1"));
      names.remove(seatNamed("never-renamed"));
      expect(names.list()).toEqual([]);
    });
  });
}
