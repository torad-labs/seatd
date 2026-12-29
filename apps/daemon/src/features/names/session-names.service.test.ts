import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { err, ok } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SessionNameRead } from "./seat-session-names.port.ts";
import { watchSessionNames } from "./session-names.service.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

describe("watchSessionNames", () => {
  test("a session's name renames its seat once: again after a failure or a new naming, not after a failed read", async () => {
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const original = seatNamed("seatd-main-01");
    const target = seatNamed("seatd-main-my-task");
    let current = original;
    let attempts = 0;
    let read: SessionNameRead | undefined = { person: "my task" };

    using watch = watchSessionNames({
      clock,
      logger,
      sessions: {
        seats: (): readonly SeatName[] => [original],
        nameNewSession: (): void => undefined,
        nameSession: (): boolean => true,
        personNameOf: (): SessionNameRead | undefined => read,
        seatNameFor: (): Promise<SeatName> => Promise.resolve(target),
      },
      renaming: {
        rename: (
          seat: SeatName,
          request: { readonly to: SeatName; readonly cause: "caller" | "session" },
        ) => {
          attempts += 1;
          if (attempts === 1) {
            return Promise.resolve(err({ kind: "nameTaken" as const, name: request.to }));
          }
          current = request.to;
          return Promise.resolve(ok({ seat, from: seat, to: request.to, isSessionNamed: false }));
        },
      },
    });

    await watch.check();
    expect(attempts).toBe(1);
    expect(current).toBe(original);

    await watch.check();
    expect(attempts).toBe(2);
    expect(current).toBe(target);

    // Once renamed, the seat keeps whatever it is called next, also past a read that could not find its session.
    current = original;
    for (const next of [read, undefined, read]) {
      read = next;
      await watch.check();
    }
    expect(current).toBe(original);

    // A session that lost the name and is given it again was named anew.
    for (const next of [{ person: undefined }, read]) {
      read = next;
      await watch.check();
    }
    expect(current).toBe(target);
  });
});
