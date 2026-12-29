import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { seatNamed } from "#kernel/_seat-names.ts";
import { settle } from "#kernel/_settle.ts";
import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SessionNameRead } from "./seat-session-names.port.ts";
import { watchSessionNames } from "./session-names.service.ts";

/** How often the watch reads the sessions' names. */
const WATCH_INTERVAL_MS = 2000;
/** Microtask turns one read of every seat's session, and the rename it asks for, takes at most. */
const READ_TURNS = 50;

const ORIGINAL = seatNamed("seatd-main-01");
const TARGET = seatNamed("seatd-main-my-task");

/** One seat as the watch finds it: its name now, what its session is called, and the renames asked for so far. */
interface NamedSeat {
  current: SeatName;
  read: SessionNameRead | undefined;
  attempts: number;
}

/** Watches one seat, whose first rename fails because its name is taken. */
function watch(seat: NamedSeat, clock: ManualClock): Disposable {
  return watchSessionNames({
    clock,
    logger: createMemoryLogger(),
    sessions: {
      seats: (): readonly SeatName[] => [ORIGINAL],
      nameNewSession: (): void => undefined,
      nameSession: (): boolean => true,
      personNameOf: (): SessionNameRead | undefined => seat.read,
      seatNameFor: (): Promise<SeatName> => Promise.resolve(TARGET),
    },
    renaming: {
      rename: (from: SeatName, request: { readonly to: SeatName; readonly cause: "caller" | "session" }) => {
        seat.attempts += 1;
        if (seat.attempts === 1) {
          return Promise.resolve(err({ kind: "nameTaken" as const, name: request.to }));
        }
        seat.current = request.to;
        return Promise.resolve(ok({ seat: from, from, to: request.to, isSessionNamed: false }));
      },
    },
  });
}

describe("watchSessionNames", () => {
  test("a session's name renames its seat once: again after a failure or a new naming, not after a failed read", async () => {
    const clock = createManualClock();
    const named: SessionNameRead = { person: "my task" };
    const seat: NamedSeat = { current: ORIGINAL, read: named, attempts: 0 };
    using _watch = watch(seat, clock);
    const nextRead = async (): Promise<void> => {
      clock.advance(WATCH_INTERVAL_MS);
      await settle(READ_TURNS);
    };

    await nextRead();
    expect(seat.attempts).toBe(1);
    expect(seat.current).toBe(ORIGINAL);

    await nextRead();
    expect(seat.attempts).toBe(2);
    expect(seat.current).toBe(TARGET);

    // Once renamed, the seat keeps whatever it is called next, also past a read that could not find its session.
    seat.current = ORIGINAL;
    for (const next of [named, undefined, named]) {
      seat.read = next;
      await nextRead();
    }
    expect(seat.current).toBe(ORIGINAL);

    // A session that lost the name and is given it again was named anew.
    for (const next of [{ person: undefined }, named]) {
      seat.read = next;
      await nextRead();
    }
    expect(seat.current).toBe(TARGET);
  });
});
