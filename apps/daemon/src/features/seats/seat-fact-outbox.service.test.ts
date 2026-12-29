import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord, SeatState } from "./seat.types.ts";
import { createSeatFactOutbox } from "./seat-fact-outbox.service.ts";
import type { SeatFact } from "./seat-facts.port.ts";

/*
 * The outbox holds what a seat operation commits until the outermost operation returns, then hands each fact on once,
 * in commit order. Only record changes that publish a fact take a revision.
 */

function seatOf(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`invalid seat ${raw}`);
  }
  return parsed.value;
}

const SEAT = seatOf("worker");
const OTHER = seatOf("other");
const EPISODE = parseSeatId("seat_7");
const LEADER = 41;
const SUCCESSOR = 42;
const FIRST = 1;
const SECOND = 2;
const THIRD = 3;
const STOPS = { attemptLimit: 1, retryDelayMs: 1 } as const;
const LIVE: Extract<SeatState, { readonly kind: "live" }> = {
  kind: "live",
  seat: SEAT,
  pid: LEADER,
  scope: undefined,
  spawnedAt: 1,
  scopeStops: STOPS,
};
const SPAWNING: Extract<SeatState, { readonly kind: "spawning" }> = {
  kind: "spawning",
  seat: SEAT,
  requestedAt: 1,
  scopeStops: STOPS,
};
const KILLING: Extract<SeatState, { readonly kind: "killing" }> = {
  kind: "killing",
  seat: SEAT,
  pid: LEADER,
  scope: undefined,
  scopeStopAttempts: 0,
  isScopeStopConfirmed: false,
  isScopeStopOutdated: false,
  isStamped: false,
  scopeStops: STOPS,
};

const SHELL = parseAbsolutePath("/bin/sh");

function recordOf(state: SeatState, pid: number | undefined): SeatRecord {
  if (!SHELL.ok) {
    throw new Error("invalid shell path");
  }
  return {
    seat: SEAT,
    state,
    executable: SHELL.value,
    isShell: true,
    pid,
    episode: EPISODE,
    episodeLabel: undefined,
    isKillRequested: false,
  };
}

function recording(): {
  readonly heard: SeatFact[];
  readonly outbox: ReturnType<typeof createSeatFactOutbox>;
} {
  const heard: SeatFact[] = [];
  const outbox = createSeatFactOutbox(
    {
      published: (fact: SeatFact): void => {
        heard.push(fact);
      },
    },
    createMemoryLogger(),
  );
  return { heard, outbox };
}

describe("the outbox's timing", () => {
  test("defers nested operations' facts until the outermost returns, then resumes immediate delivery", () => {
    const { heard, outbox } = recording();
    let heardInside = 0;
    outbox.within(() => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
      outbox.within(() => {
        outbox.committed({ kind: "removed", seat: OTHER, episode: undefined });
      });
      heardInside = heard.length;
    });
    expect(heardInside).toBe(0);
    expect(heard).toEqual([
      { kind: "screen", revision: FIRST, seat: SEAT, change: "opened" },
      { kind: "removed", revision: SECOND, seat: OTHER, episode: undefined },
    ]);

    outbox.committed(undefined);
    outbox.committed({ kind: "screen", seat: SEAT, change: "reset" });
    expect(heard).toHaveLength(THIRD);
    expect(heard.at(-1)).toEqual({ kind: "screen", revision: THIRD, seat: SEAT, change: "reset" });
  });

  test("hands on what an operation committed before it threw", () => {
    const { heard, outbox } = recording();
    expect(() =>
      outbox.within(() => {
        outbox.committed({ kind: "screen", seat: SEAT, change: "closed" });
        throw new Error("an effect failed");
      }),
    ).toThrow("an effect failed");
    expect(heard.map((fact) => fact.kind)).toEqual(["screen"]);
  });
});

describe("a tentative operation", () => {
  test("keeps its facts, numbered after the ones before, when it returns", () => {
    const { heard, outbox } = recording();
    outbox.within(() => {
      outbox.committed({ kind: "screen", seat: OTHER, change: "reset" });
      outbox.tentatively(SEAT, () => {
        outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
      });
    });
    expect(heard.map(({ revision, seat }) => [revision, seat])).toEqual([
      [FIRST, OTHER],
      [SECOND, SEAT],
    ]);
  });

  test("drops its facts, unnumbered, when it throws, and keeps what follows it gapless", () => {
    const { heard, outbox } = recording();
    const opened = (): void => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
    };
    const cancelled = (): void => {
      outbox.within(opened);
      throw new Error("the launch was cancelled");
    };
    let thrown: unknown;
    outbox.within(() => {
      try {
        outbox.tentatively(SEAT, cancelled);
      } catch (error) {
        thrown = error;
      }
      outbox.committed({ kind: "screen", seat: SEAT, change: "closed" });
    });
    expect(String(thrown)).toContain("the launch was cancelled");
    expect(heard).toEqual([{ kind: "screen", revision: FIRST, seat: SEAT, change: "closed" }]);
  });

  test("hands its kept facts to the tentative operation around it, which may still drop them", () => {
    const { heard, outbox } = recording();
    const inner = (): void => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
    };
    const outer = (): void => {
      outbox.tentatively(SEAT, inner);
      throw new Error("the outer launch failed");
    };
    expect(() => outbox.tentatively(SEAT, outer)).toThrow("the outer launch failed");
    expect(heard).toEqual([]);
  });

  test("drops only its own seat's facts when it throws: another seat's committed change inside it stands", () => {
    const { heard, outbox } = recording();
    const killsAnotherThenFails = (): void => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
      outbox.committed({ kind: "screen", seat: OTHER, change: "closed" });
      throw new Error("the extension failed after stopping another seat");
    };
    expect(() => outbox.tentatively(SEAT, killsAnotherThenFails)).toThrow("the extension failed");
    expect(heard).toEqual([{ kind: "screen", revision: FIRST, seat: OTHER, change: "closed" }]);
  });
});

describe("the outbox's readers", () => {
  test("a reader that throws is logged and the facts after it still go out", () => {
    const logger = createMemoryLogger();
    const heard: number[] = [];
    const outbox = createSeatFactOutbox(
      {
        published: (fact: SeatFact): void => {
          heard.push(fact.revision);
          if (fact.revision === FIRST) {
            throw new Error("the reader broke");
          }
        },
      },
      logger,
    );
    outbox.within(() => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "opened" });
      outbox.committed({ kind: "screen", seat: SEAT, change: "closed" });
    });
    expect(heard).toEqual([FIRST, SECOND]);
    expect(logger.lines().map((line) => line.message)).toEqual(["a seat fact reader threw"]);
  });

  test("a reader that calls the seat service back has its operation's facts follow the one it was reading", () => {
    const heard: SeatFact[] = [];
    const heardWhenCalledBack: number[] = [];
    const outbox = createSeatFactOutbox(
      {
        published: (fact: SeatFact): void => {
          heard.push(fact);
          if (fact.revision === FIRST) {
            outbox.within(() => {
              outbox.committed({ kind: "removed", seat: SEAT, episode: EPISODE });
            });
            heardWhenCalledBack.push(heard.length);
          }
        },
      },
      createMemoryLogger(),
    );
    outbox.within(() => {
      outbox.committed({ kind: "screen", seat: SEAT, change: "frozen" });
      outbox.committed({ kind: "screen", seat: OTHER, change: "opened" });
    });
    expect(heardWhenCalledBack).toEqual([1]);
    expect(heard.map((fact) => [fact.revision, fact.kind, fact.seat])).toEqual([
      [FIRST, "screen", SEAT],
      [SECOND, "screen", OTHER],
      [THIRD, "removed", SEAT],
    ]);
  });
});

describe("which committed record changes are facts", () => {
  test("entering live and killing each publish once; retrying the same stop does not re-enter killing", () => {
    const { heard, outbox } = recording();
    const live = recordOf(LIVE, LEADER);
    const killing = recordOf(KILLING, LEADER);
    outbox.changed(recordOf(SPAWNING, undefined), live);
    expect(heard).toEqual([
      {
        kind: "entered",
        revision: FIRST,
        seat: SEAT,
        episode: EPISODE,
        pid: LEADER,
        from: "spawning",
        phase: "live",
      },
    ]);
    outbox.changed(live, killing);
    expect(heard.at(-1)).toEqual({
      kind: "entered",
      revision: SECOND,
      seat: SEAT,
      episode: EPISODE,
      pid: LEADER,
      from: "live",
      phase: "killing",
    });
    outbox.changed(killing, recordOf({ ...KILLING, scopeStopAttempts: 1 }, LEADER));
    expect(heard).toHaveLength(SECOND);
  });

  test("replacing a live program names both leaders under the same episode, and a killed seat's is no fact", () => {
    const { heard, outbox } = recording();
    outbox.changed(recordOf(KILLING, LEADER), recordOf({ ...KILLING, pid: SUCCESSOR }, SUCCESSOR));
    expect(heard).toEqual([]);
    outbox.changed(recordOf(LIVE, LEADER), recordOf({ ...LIVE, pid: SUCCESSOR }, SUCCESSOR));
    expect(heard).toEqual([
      {
        kind: "leaderReplaced",
        revision: FIRST,
        seat: SEAT,
        episode: EPISODE,
        pid: SUCCESSOR,
        previousPid: LEADER,
      },
    ]);
  });

  test("a removal is its own fact, not an entered phase or a gap in revisions", () => {
    const { heard, outbox } = recording();
    outbox.changed(recordOf(LIVE, LEADER), recordOf({ kind: "removed", seat: SEAT }, LEADER));
    expect(heard).toEqual([]);
    outbox.committed({ kind: "removed", seat: SEAT, episode: EPISODE });
    expect(heard).toEqual([{ kind: "removed", revision: FIRST, seat: SEAT, episode: EPISODE }]);
  });
});
