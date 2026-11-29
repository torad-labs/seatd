import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SeatNameRepository } from "./seat-name.repository.ts";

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

/** The renames of running seats, as every store of them keeps them for the next daemon (33-session-names.md). */
export function runSeatNameRepositoryContract(label: string, make: () => SeatNameRepository): void {
  describe(`${label} keeps the renames of running seats`, () => {
    test("keeps each running seat's rename by the name it was launched under, oldest first", () => {
      const names = make();
      names.put({ seat: seatNamed("eli-1"), name: seatNamed("seatd-dev-composer"), episode: episode(1) });
      names.put({ seat: seatNamed("eli-2"), name: seatNamed("seatd-dev-perf"), episode: episode(2) });
      expect(names.list()).toEqual([
        { seat: seatNamed("eli-1"), name: seatNamed("seatd-dev-composer"), episode: episode(1) },
        { seat: seatNamed("eli-2"), name: seatNamed("seatd-dev-perf"), episode: episode(2) },
      ]);
    });

    test("a second rename of the same seat replaces the first, and a removed one is gone", () => {
      const names = make();
      names.put({ seat: seatNamed("eli-1"), name: seatNamed("seatd-dev-composer"), episode: episode(1) });
      names.put({ seat: seatNamed("eli-1"), name: seatNamed("seatd-dev-composer-fix"), episode: episode(1) });
      expect(names.list()).toEqual([
        { seat: seatNamed("eli-1"), name: seatNamed("seatd-dev-composer-fix"), episode: episode(1) },
      ]);
      names.remove(seatNamed("eli-1"));
      names.remove(seatNamed("never-renamed"));
      expect(names.list()).toEqual([]);
    });
  });
}
