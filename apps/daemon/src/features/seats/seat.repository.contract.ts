import { describe, expect, test } from "bun:test";
import { absolute, seatNamed } from "#kernel/_seat-names.ts";
import type { SeatRepository } from "./seat.repository.ts";
import type { SeatRecord } from "./seat.types.ts";

const FIRST_PID = 10;
const REPLACEMENT_PID = 11;
const OTHER_SEAT_PID = 20;
const OTHER_SEAT_REPLACEMENT_PID = 21;

function recordFor(raw: string, pid: number): SeatRecord {
  const seat = seatNamed(raw);
  return {
    seat,
    state: { kind: "settled", seat, exit: { code: 0, signal: undefined } },
    executable: absolute("/usr/bin/claude"),
    isShell: false,
    pid,
    episode: undefined,
    episodeLabel: undefined,
    isKillRequested: false,
  };
}

/** The behavior every `SeatRepository` adapter must show. */
export function runSeatRepositoryContract(name: string, create: () => SeatRepository): void {
  describe(`${name} satisfies the seat repository contract`, () => {
    test("name lookups and count track insertion, replacement and removal", () => {
      const repository = create();
      expect(repository.count()).toBe(0);
      expect(repository.live()).toEqual([]);
      expect(repository.get(seatNamed("lab-1"))).toBeUndefined();
      const record = recordFor("lab-1", FIRST_PID);
      repository.put(record);
      expect(repository.get(record.seat)).toEqual(record);
      expect(repository.count()).toBe(1);
      const replacement = recordFor("lab-1", REPLACEMENT_PID);
      repository.put(replacement);
      expect(repository.count()).toBe(1);
      expect(repository.get(record.seat)).toEqual(replacement);

      repository.remove(seatNamed("lab-9"));
      expect(repository.get(record.seat)).toEqual(replacement);
      repository.remove(record.seat);
      expect(repository.get(record.seat)).toBeUndefined();
      expect(repository.count()).toBe(0);
      expect(repository.live()).toEqual([]);
    });

    test("live lists records in the order they were first put", () => {
      const repository = create();
      repository.put(recordFor("lab-2", OTHER_SEAT_PID));
      repository.put(recordFor("lab-1", FIRST_PID));
      repository.put(recordFor("lab-2", OTHER_SEAT_REPLACEMENT_PID));
      expect(repository.live().map((record) => record.pid)).toEqual([OTHER_SEAT_REPLACEMENT_PID, FIRST_PID]);
      expect(repository.count()).toBe(2);
      repository.remove(seatNamed("lab-2"));
      expect(repository.live()).toEqual([recordFor("lab-1", FIRST_PID)]);
    });
  });
}
