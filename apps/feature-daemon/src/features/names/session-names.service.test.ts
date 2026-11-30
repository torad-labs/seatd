import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { err, ok } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { watchSessionNames } from "./session-names.service.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

describe("watchSessionNames", () => {
  test("a transient rename failure does not cache lastSeen and retries cleanly on the next tick", async () => {
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const original = seatNamed("seatd-main-01");
    const target = seatNamed("seatd-main-my-task");
    let current = original;
    let attempts = 0;

    using watch = watchSessionNames({
      clock,
      logger,
      sessions: {
        seats: (): readonly SeatName[] => [current],
        nameNewSession: (): void => undefined,
        nameSession: (): boolean => true,
        personNameOf: (): string => "my task",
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
          return Promise.resolve(ok({ seat: request.to, from: seat, to: request.to, isSessionNamed: true }));
        },
      },
    });

    await watch.check();
    expect(attempts).toBe(1);
    expect(current).toBe(original);

    await watch.check();
    expect(attempts).toBe(2);
    expect(current).toBe(target);

    // Once renamed, the same session name is cached and not renamed again.
    await watch.check();
    expect(attempts).toBe(2);
  });
});
