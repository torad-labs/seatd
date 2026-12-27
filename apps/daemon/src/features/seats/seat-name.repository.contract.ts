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

/** The renames of running seats, as every store of them keeps them for the next daemon (docs/architecture.md). */
export function runSeatNameRepositoryContract(label: string, make: () => SeatNameRepository): void {
  describe(`${label} keeps the renames of running seats`, () => {
    test("keeps a pipe seat's rename as one its caller registers the process again for", () => {
      const names = make();
      names.put({ ...held("desk", "desk-reviews", 1), isPipe: true });
      names.put(held("lab-1", "seatd-dev-composer", 2));
      expect(names.list().map((entry) => [entry.seat, entry.isPipe])).toEqual([
        [seatNamed("desk"), true],
        [seatNamed("lab-1"), false],
      ]);
    });

    test("renames are listed oldest first; replacing and removing a rename affects only that launch name", () => {
      const names = make();
      const first = held("lab-2", "seatd-dev-perf", 1);
      const second = held("lab-1", "seatd-dev-composer", 2);
      names.put(first);
      names.put(second);
      expect(names.list()).toEqual([first, second]);

      const renamed = { ...second, name: seatNamed("seatd-dev-composer-fix") };
      names.put(renamed);
      expect(names.list()).toEqual([first, renamed]);
      names.remove(second.seat);
      expect(names.list()).toEqual([first]);
      names.remove(first.seat);
      names.remove(seatNamed("never-renamed"));
      expect(names.list()).toEqual([]);
    });
  });
}
