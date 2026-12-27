import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type DoneFacts, decideDone, type RunFacts, readRun, refusalReason } from "./done.policy.ts";
import type { DoneEpisode, DoneRecord } from "./done.types.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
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

const SEAT = seatNamed("builder-a");
const THE_RUN = 7;
const DONE_AT = 5;
const RUN: DoneEpisode = { seat: SEAT, episode: episode(THE_RUN), isPipe: false, isIsolated: false };
const RECORD: DoneRecord = {
  episode: episode(THE_RUN),
  seat: SEAT,
  result: "shipped",
  doneAt: DONE_AT,
  workId: "w1",
};
const CLEAR = { queued: 0, unconfirmed: 0, turns: 0 };

const BASE: DoneFacts = {
  caller: SEAT,
  principal: "seat:builder-a",
  run: RUN,
  recorded: undefined,
  currentWork: undefined,
  clearedWork: undefined,
  askedWork: undefined,
  undelivered: CLEAR,
};

type DoneRow = readonly [string, Partial<DoneFacts>, string];
const WORK_IDS: readonly DoneRow[] = [
  ["a live, idle seat with no work is accepted", {}, "accept"],
  ["the current work named is accepted", { currentWork: "w2", askedWork: "w2" }, "accept"],
  ["another work id is refused", { currentWork: "w2", askedWork: "w1" }, "work-mismatch"],
  ["no work id while the run has one is refused", { currentWork: "w2" }, "work-mismatch"],
  ["a work id while the run has none is refused", { askedWork: "w1" }, "work-mismatch"],
  [
    "the work later input without one cleared is refused as superseded",
    { clearedWork: "w1", askedWork: "w1" },
    "work-superseded",
  ],
  ["other work than the cleared one is a mismatch", { clearedWork: "w1", askedWork: "w2" }, "work-mismatch"],
  ["no work id once the work was cleared is accepted", { clearedWork: "w1" }, "accept"],
];
const PENDING: readonly DoneRow[] = [
  [
    "no work id once the work was cleared still waits for the later message",
    { clearedWork: "w1", undelivered: { ...CLEAR, queued: 1 } },
    "undelivered-work",
  ],
  ["a queued message refuses it", { undelivered: { ...CLEAR, queued: 1 } }, "undelivered-work"],
  [
    "a typed, unconfirmed message refuses it",
    { undelivered: { ...CLEAR, unconfirmed: 1 } },
    "undelivered-work",
  ],
  ["an inbox turn not yet taken refuses it", { undelivered: { ...CLEAR, turns: 1 } }, "undelivered-work"],
];

function outcomeOf(facts: DoneFacts): string {
  const decision = decideDone(facts);
  if (decision.kind === "refuse") {
    return refusalReason(decision.refusal).split(":")[0] ?? "";
  }
  return decision.kind;
}

describe("a seat's Done", () => {
  test("only a seat with a live ordinary run may declare Done", () => {
    expect(outcomeOf({ ...BASE, caller: undefined, principal: "host" })).toBe("not-a-seat");
    expect(outcomeOf({ ...BASE, run: undefined })).toBe("not-running");
    expect(outcomeOf({ ...BASE, run: { ...RUN, isPipe: true } })).toBe("pipe-seat");
    expect(outcomeOf({ ...BASE, run: { ...RUN, isIsolated: true } })).toBe("isolated-seat");
  });

  test("work identity and undelivered input govern first acceptance, but never supersede a receipt", () => {
    for (const [why, change, expected] of [
      ...WORK_IDS,
      ...PENDING,
      ["another requested id", { askedWork: "other" }, "work-mismatch"] as const,
    ]) {
      const facts = { ...BASE, ...change };
      expect(outcomeOf(facts), why).toBe(expected);
      expect(decideDone({ ...facts, recorded: RECORD }), why).toEqual({ kind: "repeat", record: RECORD });
    }
  });

  test("an undelivered refusal names every count", () => {
    const decision = decideDone({ ...BASE, undelivered: { queued: 2, unconfirmed: 1, turns: 3 } });
    expect(decision.kind === "refuse" && refusalReason(decision.refusal)).toBe(
      "undelivered-work: 2 message(s) queued, 1 typed but not yet confirmed, 3 inbox turn(s) not yet taken",
    );
  });
});

const ENDED = { reason: "killed", at: 9, exitCode: undefined, signal: "SIGTERM" };

const RUN_BASE: RunFacts = {
  seat: SEAT,
  episode: episode(THE_RUN),
  episodeSeat: SEAT,
  isLive: true,
  record: undefined,
  end: undefined,
  workId: undefined,
  lastRefusal: undefined,
};

describe("reading one run", () => {
  test("only the matching episode supplies a result, which outlives its exit", () => {
    const current = { seat: SEAT, episode: episode(THE_RUN) };
    const ended = { isLive: false, end: ENDED };
    const done = { state: "done", seat: SEAT, record: RECORD } as const;
    for (const [why, change, expected] of [
      ["live", {}, { state: "running", ...current, workId: undefined, lastRefusal: undefined }],
      ["live with receipt", { record: RECORD }, done],
      ["ended with receipt", { ...ended, record: RECORD }, done],
      [
        "missing episode",
        { episode: undefined, episodeSeat: undefined },
        { state: "unknown", ...current, episode: undefined, reason: "no run of seat builder-a is recorded" },
      ],
      [
        "missing seat",
        { episodeSeat: undefined },
        { state: "unknown", ...current, reason: "no run seat_7 is recorded" },
      ],
      [
        "other seat",
        { episodeSeat: seatNamed("other"), record: RECORD },
        {
          state: "unknown",
          ...current,
          reason: "run seat_7 is not a run of seat builder-a; it is recorded under seat other",
        },
      ],
      [
        "missing end",
        { isLive: false },
        { state: "unknown", ...current, reason: "run seat_7 is not live and has no recorded end yet" },
      ],
      ["ended", ended, { state: "exited", seat: SEAT, episode: episode(THE_RUN), end: ENDED }],
    ] as const) {
      expect(readRun({ ...RUN_BASE, ...change }), why).toEqual(expected);
    }
  });
});
